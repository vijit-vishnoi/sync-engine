package websocket

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"github.com/vijit-vishnoi/internal/crdt"
)

func TestSyncMessageJSONSerialization(t *testing.T) {
	initMsg := SyncMessage{
		Type:    "init",
		FullDoc: []crdt.Char{},
	}
	initBytes, err := json.Marshal(initMsg)
	if err != nil {
		t.Fatalf("marshal init failed: %v", err)
	}
	initJSON := string(initBytes)
	if strings.Contains(initJSON, `"char"`) {
		t.Fatalf("init payload should omit zero char, got %s", initJSON)
	}
	if strings.Contains(initJSON, `"activeUsers"`) {
		t.Fatalf("init payload should omit nil activeUsers, got %s", initJSON)
	}
	if !strings.Contains(initJSON, `"fullDoc":[]`) {
		t.Fatalf("init payload should include empty fullDoc array, got %s", initJSON)
	}

	emptyPresence := SyncMessage{
		Type:        "presence_state",
		ActiveUsers: map[string]string{},
	}
	presenceBytes, err := json.Marshal(emptyPresence)
	if err != nil {
		t.Fatalf("marshal empty presence failed: %v", err)
	}
	if !strings.Contains(string(presenceBytes), `"activeUsers":{}`) {
		t.Fatalf("empty presence_state must serialize activeUsers as {}, got %s", string(presenceBytes))
	}

	insertZeroRune := SyncMessage{
		Type:     "insert",
		SenderId: "site-a",
		Char: crdt.Char{
			Value:    0,
			Position: []crdt.Identifier{{Digit: 1, SiteId: "site-a:0"}},
		},
	}
	insertBytes, err := json.Marshal(insertZeroRune)
	if err != nil {
		t.Fatalf("marshal insert failed: %v", err)
	}
	if !strings.Contains(string(insertBytes), `"char":`) {
		t.Fatalf("insert payload must serialize char even when value is 0, got %s", string(insertBytes))
	}

	var decoded SyncMessage
	if err := json.Unmarshal(insertBytes, &decoded); err != nil {
		t.Fatalf("unmarshal insert failed: %v", err)
	}
	if !reflect.DeepEqual(decoded.Char, insertZeroRune.Char) || decoded.SenderId != "site-a" {
		t.Fatalf("roundtrip mismatch: got %+v, want %+v", decoded, insertZeroRune)
	}
}

func TestParsePresenceMembersWithPipes(t *testing.T) {
	members := []string{
		"site-1|Alice | Dev",
		"site-2|Bob",
		"|MissingSiteID",
		"malformed-entry",
	}
	got := parsePresenceMembers(members)
	want := map[string]string{
		"site-1": "Alice | Dev",
		"site-2": "Bob",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("parsePresenceMembers mismatch: got %+v, want %+v", got, want)
	}
}
