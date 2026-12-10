import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
	CRDTEngine,
	comparePosition,
	generatePositionBetween,
	positionKey,
} from "../src/core/engine.ts";
import {
	applyMonacoChanges,
	applyRemoteSyncMessage,
	coalescePendingOps,
	shouldIgnoreRemoteMessage,
	type MonacoContentChange,
	type PendingSyncOp,
} from "../src/core/syncOps.ts";
import type { SyncMessage } from "../src/types/crdt.ts";

class SimulatedClient {
	siteId: string;
	engine: CRDTEngine;
	editorText: string;
	pendingOps: PendingSyncOp[];

	constructor(siteId: string, initialText = "") {
		this.siteId = siteId;
		this.engine = new CRDTEngine(siteId);
		this.editorText = "";
		this.pendingOps = [];
		if (initialText.length > 0) {
			this.applyLocalChange([{ rangeOffset: 0, rangeLength: 0, text: initialText }]);
		}
	}

	assertInvariant(label: string) {
		assert.equal(
			this.engine.toString(),
			this.editorText,
			`CRDT/Editor invariant violated at ${this.siteId} (${label})`
		);
	}

	applyLocalChange(changes: readonly MonacoContentChange[]) {
		// Mirror Monaco's own piece-tree execution order: sequential delete then insert per change
		for (const change of changes) {
			const normalized = change.text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
			this.editorText =
				this.editorText.slice(0, change.rangeOffset) +
				normalized +
				this.editorText.slice(change.rangeOffset + change.rangeLength);
		}
		const ops = applyMonacoChanges(this.engine, changes);
		this.pendingOps.push(...ops);
		this.assertInvariant("local");
	}

	flush(): SyncMessage[] {
		const batches = coalescePendingOps(this.pendingOps);
		this.pendingOps = [];
		return batches.map((batch) =>
			batch.type === "insert" || batch.type === "delete"
				? { type: batch.type, char: batch.char, senderId: this.siteId }
				: { type: batch.type, chars: batch.chars, senderId: this.siteId }
		);
	}

	receive(msg: SyncMessage) {
		const edits = applyRemoteSyncMessage(this.engine, msg, this.siteId);
		for (const edit of edits) {
			if (edit.kind === "insert") {
				this.editorText =
					this.editorText.slice(0, edit.index) + edit.text + this.editorText.slice(edit.index);
			} else {
				this.editorText =
					this.editorText.slice(0, edit.index) + this.editorText.slice(edit.index + 1);
			}
		}
		this.assertInvariant(`remote:${msg.type}`);
	}
}

describe("CRDT Parity & Convergence", () => {
	it("matches Go parity vectors for comparePosition and generatePositionBetween", () => {
		const p1 = generatePositionBetween([], [], "site-a");
		assert.deepEqual(p1, [{ digit: 1, siteId: "site-a" }]);

		const p2 = generatePositionBetween([], p1, "site-b");
		assert.deepEqual(p2, [
			{ digit: 0, siteId: "site-b" },
			{ digit: 1, siteId: "site-b" },
		]);
		assert.equal(comparePosition(p2, p1), -1);

		// Inserting before a 0-prefixed position with a lexicographically higher siteId must stay < p2
		const p3 = generatePositionBetween([], p2, "site-z");
		assert.equal(comparePosition(p3, p2), -1);

		const posA = [{ digit: 1, siteId: "A" }];
		const posB = [
			{ digit: 1, siteId: "A" },
			{ digit: 0, siteId: "B" },
			{ digit: 1, siteId: "B" },
		];
		const p4 = generatePositionBetween(posA, posB, "Z");
		assert.equal(comparePosition(posA, p4), -1);
		assert.equal(comparePosition(p4, posB), -1);

		const div1 = [
			{ digit: 1, siteId: "A" },
			{ digit: 5, siteId: "A" },
		];
		const div2 = [
			{ digit: 1, siteId: "B" },
			{ digit: 2, siteId: "B" },
		];
		const p5 = generatePositionBetween(div1, div2, "C");
		assert.deepEqual(p5, [
			{ digit: 1, siteId: "A" },
			{ digit: 6, siteId: "C" },
		]);
		assert.equal(comparePosition(div1, p5), -1);
		assert.equal(comparePosition(p5, div2), -1);
	});

	it("converges on concurrent inserts at the same index (including index 0)", () => {
		// Ensure both siteId ordering directions work cleanly
		const tabA = new SimulatedClient("site-z");
		const tabB = new SimulatedClient("site-a");

		// Both insert at index 0 concurrently multiple times (triggers digit: 0 branching)
		tabA.applyLocalChange([{ rangeOffset: 0, rangeLength: 0, text: "A" }]);
		tabA.applyLocalChange([{ rangeOffset: 0, rangeLength: 0, text: "1" }]);

		tabB.applyLocalChange([{ rangeOffset: 0, rangeLength: 0, text: "B" }]);
		tabB.applyLocalChange([{ rangeOffset: 0, rangeLength: 0, text: "2" }]);

		const msgsFromA = tabA.flush();
		const msgsFromB = tabB.flush();

		for (const m of msgsFromB) tabA.receive(m);
		for (const m of msgsFromA) tabB.receive(m);

		assert.equal(tabA.editorText, tabB.editorText);
		assert.equal(tabA.editorText.length, 4);

		// Now both concurrently insert at the exact middle index 2
		tabA.applyLocalChange([{ rangeOffset: 2, rangeLength: 0, text: "X" }]);
		tabB.applyLocalChange([{ rangeOffset: 2, rangeLength: 0, text: "Y" }]);

		const msgsA2 = tabA.flush();
		const msgsB2 = tabB.flush();

		for (const m of msgsB2) tabA.receive(m);
		for (const m of msgsA2) tabB.receive(m);

		assert.equal(tabA.editorText, tabB.editorText);
		assert.equal(tabA.editorText.length, 6);
	});

	it("handles autocomplete replacement (delete + insert in one event and same 50ms batch)", () => {
		const tabA = new SimulatedClient("tab-a");
		const tabB = new SimulatedClient("tab-b");

		// Case 1: Type 'h' and accept autocomplete 'HTMLHRElement' within the same 50ms window
		tabA.applyLocalChange([{ rangeOffset: 0, rangeLength: 0, text: "h" }]);
		tabA.applyLocalChange([{ rangeOffset: 0, rangeLength: 1, text: "HTMLHRElement" }]);

		const batch1 = tabA.flush();
		// Causal order must flush insert('h'), then delete('h'), then insert_batch('HTMLHRElement')
		assert.deepEqual(
			batch1.map((m) => m.type),
			["insert", "delete", "insert_batch"]
		);

		for (const m of batch1) {
			tabA.receive(m); // echoed self-broadcast must be ignored
			tabB.receive(m);
		}
		assert.equal(tabA.editorText, "HTMLHRElement");
		assert.equal(tabB.editorText, "HTMLHRElement");

		// Case 2: Separator space + type 'h' + autocomplete 'HTMLAllCollection' + ' fetchff' via backspace
		tabA.applyLocalChange([{ rangeOffset: 13, rangeLength: 0, text: " " }]);
		tabA.applyLocalChange([{ rangeOffset: 14, rangeLength: 0, text: "h" }]);
		tabA.applyLocalChange([{ rangeOffset: 14, rangeLength: 1, text: "HTMLAllCollection" }]);

		// Type " fht" -> backspace 't','h' -> type "etchff" inside one 50ms window
		tabA.applyLocalChange([{ rangeOffset: 31, rangeLength: 0, text: " fht" }]);
		tabA.applyLocalChange([{ rangeOffset: 33, rangeLength: 2, text: "" }]);
		tabA.applyLocalChange([{ rangeOffset: 33, rangeLength: 0, text: "etchff" }]);

		const batch2 = tabA.flush();
		for (const m of batch2) {
			tabB.receive(m);
		}

		assert.equal(tabA.editorText, "HTMLHRElement HTMLAllCollection fetchff");
		assert.equal(tabB.editorText, tabA.editorText);
	});

	it("handles multi-change Monaco events ordered bottom-to-top", () => {
		const tabA = new SimulatedClient("tab-a", "foo bar foo");
		for (const m of tabA.flush()) {
			// drain initial
			void m;
		}
		const tabB = new SimulatedClient("tab-b");
		tabB.engine = new CRDTEngine("tab-b", tabA.engine.document);
		tabB.editorText = tabA.editorText;
		tabB.assertInvariant("synced-init");

		// Replace both "foo" occurrences in one event (Monaco reports highest offset first)
		tabA.applyLocalChange([
			{ rangeOffset: 8, rangeLength: 3, text: "baz" },
			{ rangeOffset: 0, rangeLength: 3, text: "qux" },
		]);

		assert.equal(tabA.editorText, "qux bar baz");
		for (const m of tabA.flush()) {
			tabB.receive(m);
		}
		assert.equal(tabB.editorText, "qux bar baz");
	});

	it("converges under out-of-order delivery (delete before insert & delete+reinsert reorder)", () => {
		const tabA = new SimulatedClient("tab-a");
		const tabB = new SimulatedClient("tab-b");
		const tabC = new SimulatedClient("tab-c");

		// Tab A inserts "ab"
		tabA.applyLocalChange([{ rangeOffset: 0, rangeLength: 0, text: "ab" }]);
		const [insAB] = tabA.flush();

		// Tab B receives "ab", deletes 'a', and replaces 'b' with 'c'
		tabB.receive(insAB);
		tabB.applyLocalChange([{ rangeOffset: 0, rangeLength: 1, text: "" }]);
		tabB.applyLocalChange([{ rangeOffset: 0, rangeLength: 1, text: "c" }]);
		const opsFromB = tabB.flush();

		// Tab C receives Tab B's delete+insert ops BEFORE Tab A's original insert_batch!
		for (const m of opsFromB) {
			tabC.receive(m);
		}
		tabC.receive(insAB);

		// Tab A receives Tab B's ops
		for (const m of opsFromB) {
			tabA.receive(m);
		}

		assert.equal(tabA.editorText, "c");
		assert.equal(tabB.editorText, "c");
		assert.equal(tabC.editorText, "c");

		// Delete + re-insert at index 0 delivered out-of-order: insert('H') arrives before delete('h')
		const sender = new SimulatedClient("sender");
		const receiver = new SimulatedClient("receiver");
		sender.applyLocalChange([{ rangeOffset: 0, rangeLength: 0, text: "h" }]);
		const [insertHLower] = sender.flush();
		sender.applyLocalChange([{ rangeOffset: 0, rangeLength: 1, text: "H" }]);
		const [deleteHLower, insertHUpper] = sender.flush();

		receiver.receive(insertHLower);
		// Out of order: insertHUpper arrives before deleteHLower!
		receiver.receive(insertHUpper);
		receiver.receive(deleteHLower);

		assert.equal(sender.editorText, "H");
		assert.equal(receiver.editorText, "H");
	});

	it("ignores duplicate op deliveries and echoed self-broadcasts", () => {
		const tabA = new SimulatedClient("tab-a");
		const tabB = new SimulatedClient("tab-b");

		tabA.applyLocalChange([{ rangeOffset: 0, rangeLength: 0, text: "hello" }]);
		const msgs = tabA.flush();

		// Echoed self-broadcasts are ignored by sender
		for (const m of msgs) {
			assert.equal(shouldIgnoreRemoteMessage(m, "tab-a"), true);
			tabA.receive(m);
		}
		assert.equal(tabA.editorText, "hello");

		// presence_state and terminal_output are NOT ignored even if senderId matches
		assert.equal(
			shouldIgnoreRemoteMessage({ type: "presence_state", senderId: "tab-a" }, "tab-a"),
			false
		);
		assert.equal(
			shouldIgnoreRemoteMessage({ type: "terminal_output", output: "ok" }, "tab-a"),
			false
		);

		// Duplicate delivery to remote tab B must be idempotent
		for (const m of msgs) {
			tabB.receive(m);
			tabB.receive(m);
		}
		assert.equal(tabB.editorText, "hello");

		// Duplicate single insert & duplicate delete
		tabA.applyLocalChange([{ rangeOffset: 5, rangeLength: 0, text: "!" }]);
		const [insBang] = tabA.flush();
		tabB.receive(insBang);
		tabB.receive(insBang);
		assert.equal(tabB.editorText, "hello!");

		tabA.applyLocalChange([{ rangeOffset: 0, rangeLength: 1, text: "" }]);
		const [delH] = tabA.flush();
		tabB.receive(delH);
		tabB.receive(delH);
		assert.equal(tabB.editorText, "ello!");
	});

	it("normalizes CRLF newlines and preserves UTF-16 surrogate pair offsets", () => {
		const tabA = new SimulatedClient("tab-a");
		const tabB = new SimulatedClient("tab-b");

		tabA.applyLocalChange([{ rangeOffset: 0, rangeLength: 0, text: "a\r\n🚀\rb" }]);
		assert.equal(tabA.editorText, "a\n🚀\nb");
		// UTF-16 length: 'a'(1) + '\n'(1) + '🚀'(2) + '\n'(1) + 'b'(1) = 6
		assert.equal(tabA.engine.document.length, 6);

		for (const m of tabA.flush()) {
			tabB.receive(m);
		}
		assert.equal(tabB.editorText, "a\n🚀\nb");

		// Delete '🚀' (length 2 in UTF-16 at offset 2) and replace with '!'
		tabA.applyLocalChange([{ rangeOffset: 2, rangeLength: 2, text: "!" }]);
		for (const m of tabA.flush()) {
			tabB.receive(m);
		}
		assert.equal(tabA.editorText, "a\n!\nb");
		assert.equal(tabB.editorText, "a\n!\nb");
	});

	it("converges across 3 clients with randomized concurrent edits and shuffled delivery", () => {
		const clients = [
			new SimulatedClient("site-1"),
			new SimulatedClient("site-2"),
			new SimulatedClient("site-3"),
		];
		const inboxes: SyncMessage[][] = [[], [], []];
		let seed = 1337;
		const rand = () => {
			seed = (seed * 1664525 + 1013904223) >>> 0;
			return seed / 0x100000000;
		};
		const words = ["HTMLHRElement", "fetch", "HTMLAllCollection", "const ", "\n", "x"];

		for (let step = 0; step < 120; step++) {
			const cIdx = Math.floor(rand() * clients.length);
			const client = clients[cIdx];
			const len = client.editorText.length;
			const offset = Math.floor(rand() * (len + 1));
			const maxDel = Math.min(3, len - offset);
			const delLen = len > 0 && rand() < 0.4 ? Math.floor(rand() * (maxDel + 1)) : 0;
			const insertText =
				delLen === 0 || rand() < 0.7 ? words[Math.floor(rand() * words.length)] : "";

			if (delLen > 0 || insertText.length > 0) {
				client.applyLocalChange([
					{ rangeOffset: offset, rangeLength: delLen, text: insertText },
				]);
			}

			if (rand() < 0.5) {
				const msgs = client.flush();
				for (const m of msgs) {
					for (let j = 0; j < clients.length; j++) {
						if (j !== cIdx) {
							inboxes[j].push(m);
							// Occasionally inject duplicate messages
							if (rand() < 0.15) inboxes[j].push(m);
						}
					}
				}
			}

			// Deliver some buffered messages in arbitrary order
			for (let j = 0; j < clients.length; j++) {
				if (inboxes[j].length > 0 && rand() < 0.6) {
					const pick = Math.floor(rand() * inboxes[j].length);
					const [msg] = inboxes[j].splice(pick, 1);
					clients[j].receive(msg);
				}
			}
		}

		// Flush all remaining ops and deliver remaining inboxes
		for (let i = 0; i < clients.length; i++) {
			const msgs = clients[i].flush();
			for (const m of msgs) {
				for (let j = 0; j < clients.length; j++) {
					if (j !== i) inboxes[j].push(m);
				}
			}
		}
		for (let j = 0; j < clients.length; j++) {
			while (inboxes[j].length > 0) {
				const msg = inboxes[j].shift()!;
				clients[j].receive(msg);
			}
		}

		assert.equal(clients[0].editorText, clients[1].editorText);
		assert.equal(clients[1].editorText, clients[2].editorText);
		assert.ok(clients[0].editorText.length > 0);
	});

	it("advances opSeq on snapshot hydration so gap re-insertion never collides with tombstones", () => {
		const snapshot = [
			{ value: "h".charCodeAt(0), position: [{ digit: 1, siteId: "site-a:0" }] },
			{ value: "i".charCodeAt(0), position: [{ digit: 2, siteId: "site-a:2" }] },
		];

		const local = new CRDTEngine("site-a", snapshot);
		const peer = new CRDTEngine("site-b", snapshot);

		const deleted = local.localDelete(0);
		assert.ok(deleted);
		const reinserted = local.localInsert(0, "H".charCodeAt(0));

		assert.equal(reinserted.position[0].siteId, "site-a:3");

		// Simulate out-of-order delivery where insert arrives at peer before delete
		assert.notEqual(peer.remoteInsert(reinserted), -1);
		assert.notEqual(peer.remoteDelete(deleted), -1);

		assert.equal(local.toString(), "Hi");
		assert.equal(peer.toString(), "Hi");
	});

	it("drops late out-of-order inserts for tombstoned positions directly", () => {
		const engine = new CRDTEngine("site-b");
		const ghostChar = {
			value: "x".charCodeAt(0),
			position: [{ digit: 1, siteId: "site-a:0" }],
		};

		// Delete arrives before insert
		assert.equal(engine.remoteDelete(ghostChar), -1);
		assert.equal(engine.remoteInsert(ghostChar), -1);
		assert.deepEqual(
			applyRemoteSyncMessage(
				engine,
				{ type: "insert", char: ghostChar, senderId: "site-a" },
				"site-b"
			),
			[]
		);
		assert.equal(engine.toString(), "");
	});

	it("maintains positionKey UTF-16 parity, symmetric tie-breaking, and degenerate bounds safety", () => {
		assert.equal(
			positionKey([
				{ digit: 1, siteId: "u🚀" },
				{ digit: 0, siteId: "a:b|c" },
			]),
			"1@3:u🚀|0@5:a:b|c"
		);

		const p1 = [{ digit: 2, siteId: "site-b" }];
		const p2 = [{ digit: 1, siteId: "site-a" }];
		assert.ok(generatePositionBetween(p1, p1, "site-c").length > 0);
		assert.ok(generatePositionBetween(p1, p2, "site-c").length > 0);

		// Symmetric tie-breaking regardless of siteId lexicographical direction
		const e1 = new CRDTEngine("alpha");
		const e2 = new CRDTEngine("omega");
		const cAlpha = e1.localInsert(0, "A".charCodeAt(0));
		const cOmega = e2.localInsert(0, "Z".charCodeAt(0));
		e1.remoteInsert(cOmega);
		e2.remoteInsert(cAlpha);
		assert.equal(e1.toString(), "AZ");
		assert.equal(e2.toString(), "AZ");
	});
});
