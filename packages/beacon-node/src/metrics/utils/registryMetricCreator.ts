import {Counter, Gauge, Histogram, Registry} from "prom-client";
import {
  AvgMinMaxConfig,
  CounterConfig,
  GaugeConfig,
  HistogramConfig,
  AvgMinMax as IAvgMinMax,
  Counter as ICounter,
  GaugeExtra as IGaugeExtra,
  Histogram as IHistogram,
  LabelKeys,
  LabelsGeneric,
  MetricsRegisterCustom,
  NoLabels,
  StaticConfig,
} from "@lodestar/utils";
import {AvgMinMax} from "./avgMinMax.js";
import {GaugeExtra} from "./gauge.js";

export class RegistryMetricCreator extends Registry implements MetricsRegisterCustom {
  gauge<Labels extends LabelsGeneric = NoLabels, Name extends string = string>(
    configuration: GaugeConfig<Labels, Name>
  ): IGaugeExtra<Labels> {
    return new GaugeExtra<Labels>({...configuration, registers: [this]});
  }

  histogram<Labels extends LabelsGeneric = NoLabels, Name extends string = string>(
    configuration: HistogramConfig<Labels, Name>
  ): IHistogram<Labels> {
    return new Histogram<LabelKeys<Labels>>({...configuration, registers: [this]});
  }

  avgMinMax<Labels extends LabelsGeneric = NoLabels, Name extends string = string>(
    configuration: AvgMinMaxConfig<Labels, Name>
  ): IAvgMinMax<Labels> {
    return new AvgMinMax<Labels>({...configuration, registers: [this]});
  }

  /** Static metric to send string-based data such as versions, config params, etc */
  static<Labels extends LabelsGeneric = NoLabels, Name extends string = string>({
    name,
    help,
    value,
  }: StaticConfig<Labels, Name>): void {
    new Gauge({name, help, labelNames: Object.keys(value), registers: [this]}).set(value, 1);
  }

  counter<Labels extends LabelsGeneric = NoLabels, Name extends string = string>(
    configuration: CounterConfig<Labels, Name>
  ): ICounter<Labels> {
    return new Counter<LabelKeys<Labels>>({...configuration, registers: [this]});
  }
}
