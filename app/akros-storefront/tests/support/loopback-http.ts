import { NodeClusterHttp } from "@effect/platform-node";
import { Layer, Option } from "effect";
import { RunnerAddress, ShardingConfig } from "effect/cluster";

export const loopbackHttpLayer = NodeClusterHttp.layerHttpServer.pipe(
  Layer.provide(
    ShardingConfig.layer({ runnerListenAddress: Option.some(RunnerAddress.make("127.0.0.1", 0)) }),
  ),
);
