import type { CRDTChar, Identifier } from "../types/crdt.ts";

function comparePosition(pos1: Identifier[], pos2: Identifier[]): number {
	const minLength = Math.min(pos1.length, pos2.length);
	for (let i = 0; i < minLength; i++) {
		const id1 = pos1[i];
		const id2 = pos2[i];
		if (id1.digit < id2.digit) return -1;
		if (id1.digit > id2.digit) return 1;
		if (id1.siteId < id2.siteId) return -1;
		if (id1.siteId > id2.siteId) return 1;
	}
	if (pos1.length < pos2.length) return -1;
	if (pos1.length > pos2.length) return 1;
	return 0;
}

function positionKey(pos: Identifier[]): string {
	return pos.map((id) => `${id.digit}@${id.siteId.length}:${id.siteId}`).join("|");
}

function generatePositionBetween(
	pos1: Identifier[],
	pos2: Identifier[],
	siteId: string
): Identifier[] {
	const newPos: Identifier[] = [];
	let level = 0;
	let greaterThanPos1 = false;
	let lessThanPos2 = pos2.length === 0;

	while (true) {
		if (greaterThanPos1 && lessThanPos2) {
			newPos.push({ digit: 1, siteId });
			return newPos;
		}

		const has1 = !greaterThanPos1 && level < pos1.length;
		const has2 = !lessThanPos2 && level < pos2.length;

		if (!has1 && !has2) {
			newPos.push({ digit: 1, siteId });
			return newPos;
		}

		if (!has1 && lessThanPos2) {
			newPos.push({ digit: 1, siteId });
			return newPos;
		}

		if (has1 && !has2) {
			const id1 = pos1[level];
			newPos.push({ digit: id1.digit + 1, siteId });
			return newPos;
		}

		if (!has1 && has2) {
			const id2 = pos2[level];
			if (id2.digit > 1) {
				newPos.push({ digit: 1, siteId });
				return newPos;
			}
			if (id2.digit === 1) {
				newPos.push({ digit: 0, siteId });
				greaterThanPos1 = true;
				lessThanPos2 = true;
				level++;
				continue;
			}
			if (level + 1 < pos2.length) {
				newPos.push({ digit: id2.digit, siteId: id2.siteId });
				greaterThanPos1 = true;
				level++;
				continue;
			}
			newPos.push({ digit: id2.digit - 1, siteId });
			return newPos;
		}

		const id1 = pos1[level];
		const id2 = pos2[level];

		if (id2.digit - id1.digit > 1) {
			newPos.push({ digit: id1.digit + 1, siteId });
			return newPos;
		}

		newPos.push({ digit: id1.digit, siteId: id1.siteId });
		if (id1.digit < id2.digit || (id1.digit === id2.digit && id1.siteId < id2.siteId)) {
			lessThanPos2 = true;
		}
		level++;
	}
}

class CRDTEngine {
	siteId: string;
	document: CRDTChar[];
	private deletedPositions: Set<string>;
	private opSeq: number;

	constructor(siteId: string, initialDoc: CRDTChar[] = []) {
		this.siteId = siteId;
		this.document = [];
		this.deletedPositions = new Set<string>();
		this.opSeq = 0;

		for (const char of initialDoc) {
			this.remoteInsert(char);
		}
	}

	findIndex(char: CRDTChar): number {
		let left = 0;
		let right = this.document.length;
		while (left < right) {
			const mid = Math.floor(left + (right - left) / 2);
			const res = comparePosition(this.document[mid].position, char.position);
			if (res === -1) left = mid + 1;
			else right = mid;
		}
		return left;
	}

	private advanceOpSeqForPosition(pos: Identifier[]): void {
		if (!this.siteId) return;
		const prefix = `${this.siteId}:`;
		for (const id of pos) {
			if (!id.siteId.startsWith(prefix)) continue;
			const suffix = id.siteId.slice(prefix.length);
			if (!/^(0|[1-9]\d*)$/.test(suffix)) continue;
			const seq = Number(suffix);
			if (Number.isSafeInteger(seq) && seq + 1 > this.opSeq) {
				this.opSeq = seq + 1;
			}
		}
	}

	remoteInsert(char: CRDTChar): number {
		this.advanceOpSeqForPosition(char.position);

		const key = positionKey(char.position);
		if (this.deletedPositions.has(key)) {
			return -1;
		}

		const ind = this.findIndex(char);
		if (this.document[ind] && comparePosition(this.document[ind].position, char.position) === 0) {
			return -1;
		}

		this.document.splice(ind, 0, char);
		return ind;
	}

	remoteDelete(char: CRDTChar): number {
		this.deletedPositions.add(positionKey(char.position));

		const ind = this.findIndex(char);
		if (this.document[ind] && comparePosition(this.document[ind].position, char.position) === 0) {
			this.document.splice(ind, 1);
			return ind;
		}
		return -1;
	}

	localInsert(index: number, value: number): CRDTChar {
		const safeIndex = Math.max(0, Math.min(index, this.document.length));
		const pos1 = safeIndex - 1 >= 0 ? this.document[safeIndex - 1].position : [];
		const pos2 = safeIndex < this.document.length ? this.document[safeIndex].position : [];

		let newPos: Identifier[];
		while (true) {
			const opSiteId = `${this.siteId}:${this.opSeq++}`;
			newPos = generatePositionBetween(pos1, pos2, opSiteId);
			if (!this.deletedPositions.has(positionKey(newPos))) {
				break;
			}
		}

		const newChar: CRDTChar = {
			value,
			position: newPos,
		};
		this.document.splice(safeIndex, 0, newChar);
		return newChar;
	}

	localDelete(index: number): CRDTChar | null {
		const ch = this.document[index];
		if (!ch) return null;
		this.deletedPositions.add(positionKey(ch.position));
		this.document.splice(index, 1);
		return ch;
	}

	toString(): string {
		let out = "";
		for (const char of this.document) {
			out += char.value <= 0xffff
				? String.fromCharCode(char.value)
				: String.fromCodePoint(char.value);
		}
		return out;
	}
}

export {
	comparePosition,
	generatePositionBetween,
	positionKey,
	CRDTEngine,
};