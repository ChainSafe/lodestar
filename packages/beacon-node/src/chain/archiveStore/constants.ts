import {ArchiveMode} from "./interface.js";

export const DEFAULT_ARCHIVE_MODE = ArchiveMode.Frequency;

/** While catching up finality can advance every few seconds, too often to persist fork choice each time */
export const CATCH_UP_PERSIST_FORK_CHOICE_EVERY_EPOCHS = 8;

export const PROCESS_FINALIZED_CHECKPOINT_QUEUE_LENGTH = 256;
