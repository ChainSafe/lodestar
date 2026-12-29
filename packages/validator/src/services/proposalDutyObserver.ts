import {routes} from "@lodestar/api";
import {BeaconConfig} from "@lodestar/config";
import {IClock} from "@lodestar/state-transition";
import {Epoch, RootHex, Slot} from "@lodestar/types";
import {PubkeyHex} from "../types.js";

/** A step of a block proposal, which a failure is of */
export type ProposalStep = "signing" | "construction" | "selection";

/**
 * Told of the block proposal duties this validator client schedules and of what comes of each, to
 * measure them. Its methods never throw.
 */
export interface ProposalDutyObserver {
  /** `duties` are those of `epoch` the client acts on, as the beacon node returned them under `dependentRoot` */
  onProposerDuties(epoch: Epoch, dependentRoot: RootHex, duties: routes.validator.ProposerDuty[]): void;
  /** The duties of `pubkey` were removed with it */
  onDutiesRemoved(pubkey: PubkeyHex): void;
  /** The client acts on the duty of `pubkey` at `slot`: the proposal it is told of, if it observes the duty */
  onProposal(slot: Slot, pubkey: PubkeyHex): ProposalObserver | undefined;
}

/** One proposal, told of the steps it goes through and of how it ends */
export interface ProposalObserver {
  /** A failure from here on is one of `step` */
  reached(step: ProposalStep): void;
  /** The signed block of root `blockRoot` goes to the beacon node to be published */
  publishing(blockRoot: RootHex): void;
  /** The beacon node answered the publication with a success status */
  published(): void;
  /** The only beacon node answered the publication with 400, which refuses a block before its broadcast */
  refused(): void;
  /** The request for its block reached its timeout at `deadlineMs`, which abandons the proposal */
  timedOut(deadlineMs: number): void;
  /** The proposal threw in the step it reached last */
  failed(): void;
}

/** Makes the observer of a validator client once it knows its chain and its clock */
export type CreateProposalDutyObserver = (config: BeaconConfig, clock: IClock) => ProposalDutyObserver;
