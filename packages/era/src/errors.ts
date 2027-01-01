import {LodestarError} from "@lodestar/utils";

export enum E2StoreErrorCode {
  INT64_OUT_OF_RANGE = "E2STORE_ERROR_INT64_OUT_OF_RANGE",
}

export type E2StoreErrorType = {code: E2StoreErrorCode.INT64_OUT_OF_RANGE; value: string};

export class E2StoreError extends LodestarError<E2StoreErrorType> {}
