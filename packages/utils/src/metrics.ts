import {NonEmptyArray} from "./types.js";

export type NoLabels = Record<string, never>;
export type LabelsGeneric = Record<string, string | number>;
export type LabelKeys<Labels extends LabelsGeneric> = Extract<keyof Labels, string>;
export type CollectFn<Labels extends LabelsGeneric> = (metric: Gauge<Labels>) => void;

export interface Gauge<Labels extends LabelsGeneric = NoLabels> {
  inc: NoLabels extends Labels ? (value?: number) => void : (labels: Labels, value?: number) => void;
  dec: NoLabels extends Labels ? (value?: number) => void : (labels: Labels, value?: number) => void;
  set: NoLabels extends Labels ? (value: number) => void : (labels: Labels, value: number) => void;

  collect?(): void;

  reset(): void;
}

export interface GaugeExtra<Labels extends LabelsGeneric = NoLabels> extends Omit<Gauge<Labels>, "collect"> {
  addCollect(collectFn: CollectFn<Labels>): void;
}

export interface Histogram<Labels extends LabelsGeneric = NoLabels> {
  startTimer(): NoLabels extends Labels ? () => number : (labels: Labels) => number;
  startTimer<L extends Partial<Labels>>(
    labels?: NoLabels extends Labels ? never : L
  ): keyof Omit<Labels, keyof L> extends never ? () => number : (labels: Omit<Labels, keyof L>) => number;

  observe: NoLabels extends Labels ? (value: number) => void : (labels: Labels, value: number) => void;

  reset(): void;
}

export interface AvgMinMax<Labels extends LabelsGeneric = NoLabels> {
  addGetValuesFn(getValuesFn: () => number[]): void;

  set: NoLabels extends Labels ? (values: number[]) => void : (labels: Labels, values: number[]) => void;
}

export interface Counter<Labels extends LabelsGeneric = NoLabels> {
  inc: NoLabels extends Labels ? (value?: number) => void : (labels: Labels, value?: number) => void;
}

type ForbiddenMetricTimeSuffix = "ms" | "msec" | "millis" | "milliseconds" | "sec" | "secs" | "minutes" | "hours";
/** Rejects non-seconds time unit suffixes at compile time; time metrics must use `_seconds`. */
export type ValidMetricName<Name extends string = string> = Name extends `${string}_${ForbiddenMetricTimeSuffix}`
  ? never
  : Name;

export type GaugeConfig<Labels extends LabelsGeneric, Name extends string = string> = {
  name: ValidMetricName<Name>;
  help: string;
} & (NoLabels extends Labels ? {labelNames?: never} : {labelNames: NonEmptyArray<LabelKeys<Labels>>});

export type HistogramConfig<Labels extends LabelsGeneric, Name extends string = string> = GaugeConfig<Labels, Name> & {
  buckets: number[];
};

export type AvgMinMaxConfig<Labels extends LabelsGeneric, Name extends string = string> = GaugeConfig<Labels, Name>;

export type CounterConfig<Labels extends LabelsGeneric, Name extends string = string> = GaugeConfig<Labels, Name>;

export type StaticConfig<Labels extends LabelsGeneric, Name extends string = string> = {
  name: GaugeConfig<Labels, Name>["name"];
  help: GaugeConfig<Labels, Name>["help"];
  value: Record<LabelKeys<Labels>, string>;
};

export interface MetricsRegister {
  gauge<Labels extends LabelsGeneric = NoLabels, Name extends string = string>(
    config: GaugeConfig<Labels, Name>
  ): Gauge<Labels>;
  histogram<Labels extends LabelsGeneric = NoLabels, Name extends string = string>(
    config: HistogramConfig<Labels, Name>
  ): Histogram<Labels>;
  counter<Labels extends LabelsGeneric = NoLabels, Name extends string = string>(
    config: CounterConfig<Labels, Name>
  ): Counter<Labels>;
}

export interface MetricsRegisterExtra extends MetricsRegister {
  gauge<Labels extends LabelsGeneric = NoLabels, Name extends string = string>(
    config: GaugeConfig<Labels, Name>
  ): GaugeExtra<Labels>;
}

export interface MetricsRegisterCustom extends MetricsRegisterExtra {
  avgMinMax<Labels extends LabelsGeneric = NoLabels, Name extends string = string>(
    config: AvgMinMaxConfig<Labels, Name>
  ): AvgMinMax<Labels>;
  static<Labels extends LabelsGeneric = NoLabels, Name extends string = string>(
    config: StaticConfig<Labels, Name>
  ): void;
}

export type EndTimer = () => number;

export function withObservedDuration<T>(endTimer: EndTimer | undefined, fn: () => T): T {
  try {
    return fn();
  } finally {
    endTimer?.();
  }
}

export async function withObservedDurationAsync<T>(endTimer: EndTimer | undefined, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } finally {
    endTimer?.();
  }
}
