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
