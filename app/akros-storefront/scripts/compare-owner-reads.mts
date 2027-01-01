// node scripts/compare-owner-reads.mts --shop shop.json --owners owners.json
// Each file is a full ProductPage for the same selected products, not a card page or a cart subset.
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Console, Effect, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import {
  compareOwnerGroups,
  compareOwnerReads,
  FullCatalogAnswer,
  OwnerGroups,
} from "./compare-owner-reads-core.mts";

const command = Command.make(
  "compare-owner-reads",
  {
    groupsOnly: Flag.Boolean("groups-only").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Compare sibling sets only; --owners is the raw readOwnerProducts answer.",
      ),
    ),
    owners: Flag.FileText("owners"),
    shop: Flag.FileSchema("shop", FullCatalogAnswer, { format: "json" }),
  },
  ({ groupsOnly, owners, shop }) =>
    Effect.gen(function* compare() {
      const report = groupsOnly
        ? compareOwnerGroups(
            shop,
            yield* Schema.decodeUnknownEffect(Schema.fromJsonString(OwnerGroups))(owners),
          )
        : compareOwnerReads(
            shop,
            yield* Schema.decodeUnknownEffect(Schema.fromJsonString(FullCatalogAnswer))(owners),
          );
      yield* Console.log(
        yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Json, { space: 2 }))(report),
      );
      return yield* report.equal
        ? Effect.void
        : Effect.fail("Shop and owner reads did not establish parity");
    }),
);

NodeRuntime.runMain(
  Command.run(command, { version: "1.0.0" }).pipe(
    Effect.catchTag("SchemaError", () =>
      Console.error("Invalid or incomplete --owners answer").pipe(
        Effect.andThen(Effect.fail("Invalid owner evidence")),
      ),
    ),
    Effect.provide(NodeServices.layer),
  ),
  { disableErrorReporting: true },
);
