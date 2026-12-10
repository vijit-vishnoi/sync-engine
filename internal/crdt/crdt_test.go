package crdt

import (
	"math/rand"
	"reflect"
	"testing"
)

func TestComparePositionAndGeneratePositionBetweenParityVectors(t *testing.T) {
	// Vector 1: empty bounds
	p1 := GeneratePositionBetween(nil, nil, "site-a")
	want1 := []Identifier{{Digit: 1, SiteId: "site-a"}}
	if !reflect.DeepEqual(p1, want1) {
		t.Fatalf("empty bounds: got %+v, want %+v", p1, want1)
	}

	// Vector 2: insert before [{1, "site-a"}]
	p2 := GeneratePositionBetween(nil, p1, "site-b")
	want2 := []Identifier{{Digit: 0, SiteId: "site-b"}, {Digit: 1, SiteId: "site-b"}}
	if !reflect.DeepEqual(p2, want2) {
		t.Fatalf("before [{1, site-a}]: got %+v, want %+v", p2, want2)
	}
	if ComparePosition(p2, p1) >= 0 {
		t.Fatalf("expected p2 < p1, got %d", ComparePosition(p2, p1))
	}

	// Vector 3: insert before [{0, "site-b"}, {1, "site-b"}] from a site with higher siteId ("site-z" > "site-b")
	p3 := GeneratePositionBetween(nil, p2, "site-z")
	if ComparePosition(p3, p2) >= 0 {
		t.Fatalf("order violation: expected %+v < %+v", p3, p2)
	}

	// Vector 4: insert between [{1, "A"}] and [{1, "A"}, {0, "B"}, {1, "B"}] with "Z" > "B"
	posA := []Identifier{{Digit: 1, SiteId: "A"}}
	posB := []Identifier{{Digit: 1, SiteId: "A"}, {Digit: 0, SiteId: "B"}, {Digit: 1, SiteId: "B"}}
	p4 := GeneratePositionBetween(posA, posB, "Z")
	if ComparePosition(posA, p4) >= 0 || ComparePosition(p4, posB) >= 0 {
		t.Fatalf("expected posA < p4 < posB, got %+v", p4)
	}

	// Vector 5: diverged at level 0 by siteId ("A" < "B") with lower digit in pos2[1]
	div1 := []Identifier{{Digit: 1, SiteId: "A"}, {Digit: 5, SiteId: "A"}}
	div2 := []Identifier{{Digit: 1, SiteId: "B"}, {Digit: 2, SiteId: "B"}}
	p5 := GeneratePositionBetween(div1, div2, "C")
	want5 := []Identifier{{Digit: 1, SiteId: "A"}, {Digit: 6, SiteId: "C"}}
	if !reflect.DeepEqual(p5, want5) {
		t.Fatalf("diverged siteId bounds: got %+v, want %+v", p5, want5)
	}
	if ComparePosition(div1, p5) >= 0 || ComparePosition(p5, div2) >= 0 {
		t.Fatalf("expected div1 < p5 < div2, got %+v", p5)
	}
}

func TestGeneratePositionBetweenRandomizedInvariants(t *testing.T) {
	rng := rand.New(rand.NewSource(42))
	sites := []string{"site-a", "site-b", "site-z"}
	doc := &Document{}

	for step := 0; step < 500; step++ {
		idx := 0
		if len(doc.Chars) > 0 {
			idx = rng.Intn(len(doc.Chars) + 1)
		}
		var pos1, pos2 []Identifier
		if idx > 0 {
			pos1 = doc.Chars[idx-1].Position
		}
		if idx < len(doc.Chars) {
			pos2 = doc.Chars[idx].Position
		}
		site := sites[rng.Intn(len(sites))]
		newPos := GeneratePositionBetween(pos1, pos2, site)

		if len(pos1) > 0 && ComparePosition(pos1, newPos) >= 0 {
			t.Fatalf("step %d: expected pos1 < newPos; pos1=%+v newPos=%+v", step, pos1, newPos)
		}
		if len(pos2) > 0 && ComparePosition(newPos, pos2) >= 0 {
			t.Fatalf("step %d: expected newPos < pos2; newPos=%+v pos2=%+v", step, newPos, pos2)
		}

		doc.Insert(Char{Value: rune('a' + (step % 26)), Position: newPos})
		for i := 0; i < len(doc.Chars)-1; i++ {
			if ComparePosition(doc.Chars[i].Position, doc.Chars[i+1].Position) >= 0 {
				t.Fatalf("document out of order at %d", i)
			}
		}
	}
}

func TestInsertIdempotencyAndDuplicatePositions(t *testing.T) {
	doc := &Document{}
	pos := []Identifier{{Digit: 1, SiteId: "site-a:0"}}

	doc.Insert(Char{Value: 'H', Position: pos})
	doc.Insert(Char{Value: 'H', Position: pos})
	doc.Insert(Char{Value: 'X', Position: pos})

	if len(doc.Chars) != 1 || doc.ToString() != "H" {
		t.Fatalf("expected single char 'H', got len=%d str=%q", len(doc.Chars), doc.ToString())
	}
}

func TestDeleteBeforeInsertOutOfOrder(t *testing.T) {
	doc := &Document{}
	c1 := Char{Value: 'h', Position: []Identifier{{Digit: 1, SiteId: "site-a:0"}}}
	c2 := Char{Value: 'i', Position: []Identifier{{Digit: 2, SiteId: "site-a:1"}}}

	// Delete arrives before Insert for c1
	doc.Delete(c1)
	doc.Insert(c2)
	doc.Insert(c1)

	if doc.ToString() != "i" {
		t.Fatalf("expected 'i' (c1 must not resurrect), got %q", doc.ToString())
	}
}

func TestToStringUTF16SurrogatesAndNewlines(t *testing.T) {
	doc := &Document{}
	// "a🚀\nb" represented as UTF-16 code units from JS charCodeAt
	units := []rune{'a', 0xD83D, 0xDE80, '\n', 'b'}
	for i, u := range units {
		doc.Insert(Char{
			Value:    u,
			Position: []Identifier{{Digit: i + 1, SiteId: "site-a"}},
		})
	}
	want := "a🚀\nb"
	if got := doc.ToString(); got != want {
		t.Fatalf("ToString mismatch: got %q, want %q", got, want)
	}
}

func TestToStringUnpairedSurrogates(t *testing.T) {
	doc := &Document{}
	doc.Insert(Char{Value: 0xD83D, Position: []Identifier{{Digit: 1, SiteId: "site-a"}}})
	doc.Insert(Char{Value: 'x', Position: []Identifier{{Digit: 2, SiteId: "site-a"}}})
	if got := doc.ToString(); got != "\uFFFDx" {
		t.Fatalf("expected unpaired surrogate replacement + 'x', got %q", got)
	}
}

func TestPositionKeyUTF16Parity(t *testing.T) {
	pos := []Identifier{
		{Digit: 1, SiteId: "u🚀"},
		{Digit: 0, SiteId: "a:b|c"},
	}
	want := "1@3:u🚀|0@5:a:b|c"
	if got := PositionKey(pos); got != want {
		t.Fatalf("PositionKey mismatch: got %q, want %q", got, want)
	}
}

func TestGeneratePositionBetweenEqualAndInvertedBounds(t *testing.T) {
	p1 := []Identifier{{Digit: 2, SiteId: "site-b"}}
	p2 := []Identifier{{Digit: 1, SiteId: "site-a"}}

	if got := GeneratePositionBetween(p1, p1, "site-c"); len(got) == 0 {
		t.Fatalf("expected non-empty position for equal bounds")
	}
	if got := GeneratePositionBetween(p1, p2, "site-c"); len(got) == 0 {
		t.Fatalf("expected non-empty position for inverted bounds")
	}
}

func TestHydrateUnsortedAndDuplicateSnapshot(t *testing.T) {
	doc := &Document{}
	c2 := Char{Value: 'b', Position: []Identifier{{Digit: 2, SiteId: "site-a:1"}}}
	c1 := Char{Value: 'a', Position: []Identifier{{Digit: 1, SiteId: "site-a:0"}}}
	c1Dup := Char{Value: 'x', Position: []Identifier{{Digit: 1, SiteId: "site-a:0"}}}

	doc.Hydrate([]Char{c2, c1, c1Dup})
	if doc.ToString() != "ab" || len(doc.Chars) != 2 {
		t.Fatalf("Hydrate failed: got %q (len=%d)", doc.ToString(), len(doc.Chars))
	}
}

func TestNewDocumentOpSeqHydrationAndGapReinsertion(t *testing.T) {
	snapshot := []Char{
		{Value: 'h', Position: []Identifier{{Digit: 1, SiteId: "site-a:0"}}},
		{Value: 'i', Position: []Identifier{{Digit: 2, SiteId: "site-a:2"}}},
	}

	localDoc := NewDocument("site-a", snapshot)
	peerDoc := NewDocument("site-b", snapshot)

	deletedChar, ok := localDoc.LocalDelete(0)
	if !ok {
		t.Fatalf("expected LocalDelete(0) to succeed")
	}
	reinserted := localDoc.LocalInsert(0, 'H')

	// Must advance past site-a:2 -> site-a:3 instead of colliding with site-a:0 tombstone
	if reinserted.Position[0].SiteId != "site-a:3" {
		t.Fatalf("expected opSeq to advance to site-a:3, got %q", reinserted.Position[0].SiteId)
	}

	// Out-of-order delivery to peer: insert arrives before delete
	peerDoc.Insert(reinserted)
	peerDoc.Delete(deletedChar)

	if localDoc.ToString() != "Hi" || peerDoc.ToString() != "Hi" {
		t.Fatalf("convergence failed: local=%q peer=%q", localDoc.ToString(), peerDoc.ToString())
	}
}

