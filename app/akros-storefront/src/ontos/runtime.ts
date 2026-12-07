import "server-only";
import { Layer, ManagedRuntime } from "effect";

/** Server runtime shared by Next request adapters. */
export const storefrontRuntime = ManagedRuntime.make(Layer.empty);
