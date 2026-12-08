import { CRDTEngine } from "./engine.ts";
import type { CRDTChar, SyncMessage } from "../types/crdt.ts";

export interface MonacoContentChange {
	readonly rangeOffset: number;
	readonly rangeLength: number;
	readonly text: string;
}

export type PendingSyncOp =
	| { type: "insert"; char: CRDTChar }
	| { type: "delete"; char: CRDTChar };

export type SyncBatchPayload =
	| { type: "insert"; char: CRDTChar }
	| { type: "delete"; char: CRDTChar }
	| { type: "insert_batch"; chars: CRDTChar[] }
	| { type: "delete_batch"; chars: CRDTChar[] };

export type RemoteModelEdit =
	| { kind: "insert"; index: number; text: string }
	| { kind: "delete"; index: number };

export function normalizeNewlines(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function charValueToString(value: number): string {
	return value <= 0xffff ? String.fromCharCode(value) : String.fromCodePoint(value);
}

/**
 * Applies Monaco `event.changes` sequentially to the local CRDT engine.
 * Monaco reports `changes` ordered from bottom to top of the document so each
 * `rangeOffset` matches the live document indices as changes are processed.
 * For each change, deletes `rangeLength` characters before inserting `text`.
 */
export function applyMonacoChanges(
	engine: CRDTEngine,
	changes: readonly MonacoContentChange[]
): PendingSyncOp[] {
	const ops: PendingSyncOp[] = [];

	for (const change of changes) {
		const index = change.rangeOffset;
		const length = change.rangeLength;
		const text = normalizeNewlines(change.text);

		if (length > 0) {
			for (let i = 0; i < length; i++) {
				const deletedChar = engine.localDelete(index);
				if (deletedChar) {
					ops.push({ type: "delete", char: deletedChar });
				}
			}
		}

		if (text.length > 0) {
			let currentInsertIndex = index;
			for (let i = 0; i < text.length; i++) {
				const charValue = text.charCodeAt(i);
				const insertedChar = engine.localInsert(currentInsertIndex, charValue);
				ops.push({ type: "insert", char: insertedChar });
				currentInsertIndex++;
			}
		}
	}

	return ops;
}

/**
 * Coalesces only adjacent operations of the same kind so causal order between
 * deletes and inserts (e.g., autocomplete replacement) is strictly preserved.
 */
export function coalescePendingOps(ops: readonly PendingSyncOp[]): SyncBatchPayload[] {
	const batches: SyncBatchPayload[] = [];

	for (const op of ops) {
		const last = batches[batches.length - 1];
		if (op.type === "insert") {
			if (last && last.type === "insert") {
				batches[batches.length - 1] = { type: "insert_batch", chars: [last.char, op.char] };
			} else if (last && last.type === "insert_batch") {
				last.chars.push(op.char);
			} else {
				batches.push({ type: "insert", char: op.char });
			}
		} else {
			if (last && last.type === "delete") {
				batches[batches.length - 1] = { type: "delete_batch", chars: [last.char, op.char] };
			} else if (last && last.type === "delete_batch") {
				last.chars.push(op.char);
			} else {
				batches.push({ type: "delete", char: op.char });
			}
		}
	}

	return batches;
}

export function shouldIgnoreRemoteMessage(msg: SyncMessage, localSiteId: string): boolean {
	if (msg.type === "presence_state" || msg.type === "terminal_output" || msg.type === "init") {
		return false;
	}
	return msg.senderId === localSiteId;
}

export function isDocumentMutationMessage(msg: SyncMessage): boolean {
	return (
		msg.type === "insert" ||
		msg.type === "delete" ||
		msg.type === "insert_batch" ||
		msg.type === "delete_batch"
	);
}

export function applyRemoteSyncMessage(
	engine: CRDTEngine,
	msg: SyncMessage,
	localSiteId: string
): RemoteModelEdit[] {
	if (shouldIgnoreRemoteMessage(msg, localSiteId)) {
		return [];
	}

	const edits: RemoteModelEdit[] = [];

	if (msg.type === "insert" && msg.char) {
		const index = engine.remoteInsert(msg.char);
		if (index !== -1) {
			edits.push({ kind: "insert", index, text: charValueToString(msg.char.value) });
		}
	} else if (msg.type === "delete" && msg.char) {
		const index = engine.remoteDelete(msg.char);
		if (index !== -1) {
			edits.push({ kind: "delete", index });
		}
	} else if (msg.type === "insert_batch" && msg.chars) {
		for (const char of msg.chars) {
			const index = engine.remoteInsert(char);
			if (index !== -1) {
				edits.push({ kind: "insert", index, text: charValueToString(char.value) });
			}
		}
	} else if (msg.type === "delete_batch" && msg.chars) {
		for (const char of msg.chars) {
			const index = engine.remoteDelete(char);
			if (index !== -1) {
				edits.push({ kind: "delete", index });
			}
		}
	}

	return edits;
}
