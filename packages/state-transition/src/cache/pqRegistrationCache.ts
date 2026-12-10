import {RootHex, ValidatorIndex} from "@lodestar/types";

/**
 * Validators that registered each PQ public key in a processed state. It is shared by all states and only
 * grows, so it is a superset of any one state's registrations and every candidate must be confirmed against
 * that state's entry.
 */
export class PqPubkeyRegistrants {
  private readonly registrants = new Map<RootHex, ValidatorIndex[]>();

  add(pqPubkeyHex: RootHex, validatorIndex: ValidatorIndex): void {
    const registrants = this.registrants.get(pqPubkeyHex);
    if (registrants === undefined) {
      this.registrants.set(pqPubkeyHex, [validatorIndex]);
    } else if (!registrants.includes(validatorIndex)) {
      registrants.push(validatorIndex);
    }
  }

  get(pqPubkeyHex: RootHex): readonly ValidatorIndex[] {
    return this.registrants.get(pqPubkeyHex) ?? [];
  }
}

export const pqPubkeyRegistrants = new PqPubkeyRegistrants();

/**
 * Position of each validator's entry in `validator_pq_registrations` of one state. Clones share an instance
 * until one of them changes it.
 */
export class PqRegistrationPositions {
  /** Set once a clone holds this instance, so the next change copies it first */
  shared = false;
  /** Whether every registration of the state was added to `pqPubkeyRegistrants` */
  seeded = false;
  /** Length of the registrations these positions describe; a state with another length rebuilds them */
  registrationsLen: number;

  constructor(
    /** Position plus one of each validator's registration, 0 when it has none */
    private positions: Uint32Array,
    registrationsLen: number
  ) {
    this.registrationsLen = registrationsLen;
  }

  get(validatorIndex: ValidatorIndex): number | null {
    const position = validatorIndex < this.positions.length ? this.positions[validatorIndex] : 0;
    return position === 0 ? null : position - 1;
  }

  set(validatorIndex: ValidatorIndex, position: number | null): void {
    if (validatorIndex >= this.positions.length) {
      if (position === null) {
        return;
      }
      const positions = new Uint32Array(Math.max(validatorIndex + 1, this.positions.length * 2));
      positions.set(this.positions);
      this.positions = positions;
    }
    this.positions[validatorIndex] = position === null ? 0 : position + 1;
  }

  clone(): PqRegistrationPositions {
    const copy = new PqRegistrationPositions(this.positions.slice(), this.registrationsLen);
    copy.seeded = this.seeded;
    return copy;
  }
}
