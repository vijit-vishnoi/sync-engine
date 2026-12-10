package websocket

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"strings"
	"time"

	"github.com/gorilla/websocket"
	"github.com/redis/go-redis/v9"
	"github.com/vijit-vishnoi/internal/crdt"
	"github.com/vijit-vishnoi/internal/executor"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

type Hub struct {
	clients        map[*Client]bool
	broadcast      chan []byte
	forward        chan []byte
	register       chan *Client
	unregister     chan *Client
	document       *crdt.Document
	collection     *mongo.Collection
	needsSaving    bool
	roomId         string
	executor       executor.CodeExecutor
	LastExuecution time.Time
	redisClient    *redis.Client
	ctx            context.Context
}

type Client struct {
	hub         *Hub
	conn        *websocket.Conn
	send        chan []byte
	SiteID      string
	DisplayName string
}

type SyncMessage struct {
	Type        string            `json:"type"`
	Char        crdt.Char         `json:"char,omitzero"`
	Chars       []crdt.Char       `json:"chars,omitempty"`
	FullDoc     []crdt.Char       `json:"fullDoc,omitzero"`
	SenderId    string            `json:"senderId,omitempty"`
	LineNumber  int               `json:"lineNumber,omitempty"`
	Column      int               `json:"column,omitempty"`
	DisplayName string            `json:"displayName,omitempty"`
	LanguageID  int               `json:"languageId,omitempty"`
	Output      string            `json:"output,omitempty"`
	ActiveUsers map[string]string `json:"activeUsers,omitzero"`
}

type MongoDocument struct {
	ID    string      `bson:"_id"`
	Chars []crdt.Char `bson:"chars"`
}

func NewHub(collection *mongo.Collection, roomId string, exec executor.CodeExecutor, redisClient *redis.Client) *Hub {
	h := &Hub{
		register:    make(chan *Client),
		unregister:  make(chan *Client),
		clients:     make(map[*Client]bool),
		broadcast:   make(chan []byte),
		forward:     make(chan []byte),
		document:    &crdt.Document{},
		collection:  collection,
		roomId:      roomId,
		executor:    exec,
		redisClient: redisClient,
		ctx:         context.Background(),
	}
	h.loadDocument()

	go h.subscribeToRedis()

	return h
}

func (h *Hub) subscribeToRedis() {
	pubsub := h.redisClient.Subscribe(h.ctx, "room:"+h.roomId)
	defer pubsub.Close()

	ch := pubsub.Channel()

	for msg := range ch {
		h.broadcast <- []byte(msg.Payload)
	}
}

func parsePresenceMembers(members []string) map[string]string {
	users := make(map[string]string)
	for _, member := range members {
		parts := strings.SplitN(member, "|", 2)
		if len(parts) == 2 && parts[0] != "" {
			users[parts[0]] = parts[1]
		}
	}
	return users
}

func (h *Hub) removeClientPresence(client *Client) {
	if client.SiteID != "" {
		member := client.SiteID + "|" + client.DisplayName
		h.redisClient.ZRem(h.ctx, "room_presence:"+h.roomId, member)
	}
}

func (h *Hub) publishPresenceState() {
	members, err := h.redisClient.ZRange(h.ctx, "room_presence:"+h.roomId, 0, -1).Result()
	if err == nil {
		msg := SyncMessage{
			Type:        "presence_state",
			ActiveUsers: parsePresenceMembers(members),
		}
		bytes, marshalErr := json.Marshal(msg)
		if marshalErr == nil {
			h.redisClient.Publish(h.ctx, "room:"+h.roomId, bytes)
		}
	}
}

func (h *Hub) Run() {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case client := <-h.register:
			h.clients[client] = true
			fullDoc := h.document.Chars
			if fullDoc == nil {
				fullDoc = []crdt.Char{}
			}
			initMsg := SyncMessage{
				Type:    "init",
				FullDoc: fullDoc,
			}
			initBytes, err := json.Marshal(initMsg)
			if err == nil {
				client.send <- initBytes
			}
			if client.SiteID != "" {
				member := client.SiteID + "|" + client.DisplayName
				h.redisClient.ZAdd(h.ctx, "room_presence:"+h.roomId, redis.Z{
					Score:  float64(time.Now().Unix()),
					Member: member,
				})
			}
			h.publishPresenceState()

		case client := <-h.unregister:
			if _, ok := h.clients[client]; ok {
				delete(h.clients, client)
				close(client.send)
				h.removeClientPresence(client)
				h.publishPresenceState()
			}

		case message := <-h.forward:
			var syncMsg SyncMessage
			err := json.Unmarshal(message, &syncMsg)
			if err == nil {
				if syncMsg.Type == "heartbeat" {
					if syncMsg.SenderId != "" {
						member := syncMsg.SenderId + "|" + syncMsg.DisplayName
						h.redisClient.ZAdd(h.ctx, "room_presence:"+h.roomId, redis.Z{
							Score:  float64(time.Now().Unix()),
							Member: member,
						})
					}
					continue
				}
				if syncMsg.Type == "execute" {
					if time.Since(h.LastExuecution) < 2*time.Second {
						errMssg := SyncMessage{
							Type:   "terminal_output",
							Output: "System: Cooldown active. Please wait 2 seconds before running again.",
						}
						if errBytes, marshalErr := json.Marshal(errMssg); marshalErr == nil {
							h.redisClient.Publish(h.ctx, "room:"+h.roomId, errBytes)
						}
						continue
					}

					h.LastExuecution = time.Now()

					codeString := h.document.ToString()
					langID := syncMsg.LanguageID

					go func(code string, languageID int) {
						result, execErr := h.executor.Execute(code, languageID)
						if execErr != nil {
							log.Println("Execution error:", execErr)
							if result == "" {
								result = "System: Execution failed."
							}
						}
						outputMsg := SyncMessage{
							Type:   "terminal_output",
							Output: result,
						}
						if outputBytes, marshalErr := json.Marshal(outputMsg); marshalErr == nil {
							h.redisClient.Publish(h.ctx, "room:"+h.roomId, outputBytes)
						}
					}(codeString, langID)
				} else {
					h.redisClient.Publish(h.ctx, "room:"+h.roomId, message)
				}
			} else {
				log.Println("Error parsing message:", err)
			}

		case message := <-h.broadcast:
			var syncMsg SyncMessage
			err := json.Unmarshal(message, &syncMsg)
			if err == nil {
				switch syncMsg.Type {
				case "insert":
					h.document.Insert(syncMsg.Char)
					h.needsSaving = true
				case "delete":
					h.document.Delete(syncMsg.Char)
					h.needsSaving = true
				case "insert_batch":
					for _, char := range syncMsg.Chars {
						h.document.Insert(char)
					}
					h.needsSaving = true
				case "delete_batch":
					for _, char := range syncMsg.Chars {
						h.document.Delete(char)
					}
					h.needsSaving = true
				}
			} else {
				log.Println("Error parsing broadcast message:", err)
			}

			presenceChanged := false
			for client := range h.clients {
				select {
				case client.send <- message:
				default:
					close(client.send)
					delete(h.clients, client)
					h.removeClientPresence(client)
					presenceChanged = true
				}
			}
			if presenceChanged {
				h.publishPresenceState()
			}

		case <-ticker.C:
			if h.needsSaving {
				lockKey := "save_lock:" + h.roomId

				acquired, lockErr := h.redisClient.SetNX(h.ctx, lockKey, "locked", 3*time.Second).Result()

				if lockErr != nil {
					log.Println("Failed to acquire save lock for room", h.roomId, ":", lockErr)
				} else if acquired {
					if saveErr := h.saveDocument(); saveErr == nil {
						h.needsSaving = false
					}
				} else {
					log.Println("Another server is saving room", h.roomId, "-> Skipping Mongo write.")
				}
			}
			cutoff := float64(time.Now().Unix() - 10)
			cutoffStr := fmt.Sprintf("%f", cutoff)
			removed, zErr := h.redisClient.ZRemRangeByScore(h.ctx, "room_presence:"+h.roomId, "-inf", cutoffStr).Result()
			if len(h.clients) > 0 || (zErr == nil && removed > 0) {
				h.publishPresenceState()
			}
		}
	}
}

func (h *Hub) loadDocument() {
	ctx := context.TODO()
	var mongoDoc MongoDocument
	err := h.collection.FindOne(ctx, bson.M{"_id": h.roomId}).Decode(&mongoDoc)
	switch err {
	case nil:
		h.document.Hydrate(mongoDoc.Chars)
		fmt.Println("Loaded existing document from MongoDB!")
	case mongo.ErrNoDocuments:
		emptyDoc := MongoDocument{
			ID:    h.roomId,
			Chars: []crdt.Char{},
		}
		_, insertErr := h.collection.InsertOne(ctx, emptyDoc)
		if insertErr != nil {
			fmt.Println("Error inserting new document", insertErr)
		} else {
			fmt.Println("Created new document in MongoDB!")
		}
	default:
		fmt.Println("Error querying MongoDB: ", err)
	}
}

func (h *Hub) saveDocument() error {
	ctx := context.TODO()
	filter := bson.M{"_id": h.roomId}

	charsToSave := h.document.Chars
	if charsToSave == nil {
		charsToSave = []crdt.Char{}
	}

	update := bson.M{
		"$set": bson.M{
			"chars": charsToSave,
		},
	}
	opts := options.UpdateOne().SetUpsert(true)
	_, err := h.collection.UpdateOne(ctx, filter, update, opts)
	if err != nil {
		log.Println("Failed to auto-save to MongoDB: ", err)
		return err
	}
	log.Println("Auto-saved document to MongoDB!")
	return nil
}
