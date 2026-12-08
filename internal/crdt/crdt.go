package crdt

import (
	"fmt"
	"sort"
	"strings"
	"unicode/utf16"
)

type Identifier struct {
	Digit  int    `json:"digit"`
	SiteId string `json:"siteId"`
}

type Char struct {
	Value    rune         `json:"value"`
	Position []Identifier `json:"position"`
}

type Document struct {
	Chars   []Char `json:"chars"`
	deleted map[string]struct{}
}

func positionKey(pos []Identifier) string {
	var sb strings.Builder
	for i, id := range pos {
		if i > 0 {
			sb.WriteByte('|')
		}
		fmt.Fprintf(&sb, "%d@%d:%s", id.Digit, len(id.SiteId), id.SiteId)
	}
	return sb.String()
}

func (doc *Document) ensureDeletedMap() {
	if doc.deleted == nil {
		doc.deleted = make(map[string]struct{})
	}
}

func (doc *Document) Insert(char Char) {
	doc.ensureDeletedMap()
	key := positionKey(char.Position)
	if _, wasDeleted := doc.deleted[key]; wasDeleted {
		return
	}

	index := sort.Search(len(doc.Chars), func(i int) bool {
		return ComparePosition(doc.Chars[i].Position, char.Position) >= 0
	})
	if index < len(doc.Chars) && ComparePosition(doc.Chars[index].Position, char.Position) == 0 {
		return
	}
	doc.Chars = append(doc.Chars[:index], append([]Char{char}, doc.Chars[index:]...)...)
}

func (doc *Document) Delete(char Char) {
	doc.ensureDeletedMap()
	doc.deleted[positionKey(char.Position)] = struct{}{}

	index := sort.Search(len(doc.Chars), func(i int) bool {
		return ComparePosition(doc.Chars[i].Position, char.Position) >= 0
	})
	if index < len(doc.Chars) && ComparePosition(doc.Chars[index].Position, char.Position) == 0 {
		doc.Chars = append(doc.Chars[:index], doc.Chars[index+1:]...)
	}
}

func GeneratePositionBetween(pos1, pos2 []Identifier, siteId string) []Identifier {
	var newPos []Identifier
	level := 0
	greaterThanPos1 := false
	lessThanPos2 := len(pos2) == 0

	for {
		if greaterThanPos1 && lessThanPos2 {
			newPos = append(newPos, Identifier{Digit: 1, SiteId: siteId})
			return newPos
		}

		has1 := !greaterThanPos1 && level < len(pos1)
		has2 := !lessThanPos2 && level < len(pos2)

		if !has1 && lessThanPos2 {
			newPos = append(newPos, Identifier{Digit: 1, SiteId: siteId})
			return newPos
		}

		if has1 && !has2 {
			id1 := pos1[level]
			newPos = append(newPos, Identifier{Digit: id1.Digit + 1, SiteId: siteId})
			return newPos
		}

		if !has1 && has2 {
			id2 := pos2[level]
			if id2.Digit > 1 {
				newPos = append(newPos, Identifier{Digit: 1, SiteId: siteId})
				return newPos
			}
			if id2.Digit == 1 {
				newPos = append(newPos, Identifier{Digit: 0, SiteId: siteId})
				greaterThanPos1 = true
				lessThanPos2 = true
				level++
				continue
			}
			if level+1 < len(pos2) {
				newPos = append(newPos, Identifier{Digit: id2.Digit, SiteId: id2.SiteId})
				greaterThanPos1 = true
				level++
				continue
			}
			newPos = append(newPos, Identifier{Digit: id2.Digit - 1, SiteId: siteId})
			return newPos
		}

		id1 := pos1[level]
		id2 := pos2[level]

		if id2.Digit-id1.Digit > 1 {
			newPos = append(newPos, Identifier{Digit: id1.Digit + 1, SiteId: siteId})
			return newPos
		}

		newPos = append(newPos, Identifier{Digit: id1.Digit, SiteId: id1.SiteId})
		if id1.Digit < id2.Digit || (id1.Digit == id2.Digit && id1.SiteId < id2.SiteId) {
			lessThanPos2 = true
		}
		level++
	}
}

func ComparePosition(pos1, pos2 []Identifier) int {
	minLength := min(len(pos1), len(pos2))
	for i := 0; i < minLength; i++ {
		id1 := pos1[i]
		id2 := pos2[i]
		if id1.Digit < id2.Digit {
			return -1
		}
		if id1.Digit > id2.Digit {
			return 1
		}
		if id1.SiteId < id2.SiteId {
			return -1
		} else if id1.SiteId > id2.SiteId {
			return 1
		}
	}
	if len(pos1) < len(pos2) {
		return -1
	}
	if len(pos1) > len(pos2) {
		return 1
	}
	return 0
}

func (d *Document) ToString() string {
	var sb strings.Builder
	for i := 0; i < len(d.Chars); i++ {
		r := d.Chars[i].Value
		if r >= 0xD800 && r <= 0xDBFF && i+1 < len(d.Chars) {
			next := d.Chars[i+1].Value
			if next >= 0xDC00 && next <= 0xDFFF {
				sb.WriteRune(utf16.DecodeRune(r, next))
				i++
				continue
			}
		}
		sb.WriteRune(r)
	}
	return sb.String()
}