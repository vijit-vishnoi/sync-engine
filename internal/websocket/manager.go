package websocket

import (
	"crypto/tls"
	"os"
	"sync"

	"github.com/redis/go-redis/v9"
	"github.com/vijit-vishnoi/internal/executor"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

type RoomManager struct {
	rooms       map[string]*Hub
	collection  *mongo.Collection
	mutex       sync.RWMutex
	executor    executor.CodeExecutor
	redisClient *redis.Client
}

func NewRoomManager(collection *mongo.Collection, exec executor.CodeExecutor) *RoomManager {
	redisAddr := os.Getenv("REDIS_URL")
	if redisAddr == "" {
		redisAddr = "127.0.0.1:6379"
	}
	redisPassword := os.Getenv("REDIS_PASSWORD")

	rdb := redis.NewClient(&redis.Options{
		Addr:     redisAddr,
		Password: redisPassword,
		TLSConfig: &tls.Config{
			MinVersion: tls.VersionTLS12,
		},
	})

	return &RoomManager{
		rooms:       make(map[string]*Hub),
		collection:  collection,
		executor:    exec,
		redisClient: rdb,
	}
}

func (rm *RoomManager) GetOrCreateRoom(roomId string) *Hub {
	rm.mutex.RLock()
	if hub, exists := rm.rooms[roomId]; exists {
		rm.mutex.RUnlock()
		return hub
	}
	rm.mutex.RUnlock()

	rm.mutex.Lock()
	defer rm.mutex.Unlock()

	// Re-check in case another goroutine created the room while we waited for the write lock
	if hub, exists := rm.rooms[roomId]; exists {
		return hub
	}

	hub := NewHub(rm.collection, roomId, rm.executor, rm.redisClient)
	go hub.Run()

	rm.rooms[roomId] = hub
	return hub
}