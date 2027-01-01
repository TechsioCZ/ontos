/// <reference types="node" />
// A fresh Node realm selects the published React server condition before module initialization.
import { stdin, stdout } from "node:process";
import { Predicate, Schema } from "effect";

/**
 * Next publishes this native Flight encoder without TypeScript declarations.
 * Its model is serialized as Flight, and pipe accepts the destination writable.
 * @param {unknown} value The published server module's encoder export.
 * @returns {value is (model: unknown, clientManifest: object) => { pipe: (destination: import("node:stream").Writable) => import("node:stream").Writable }} Whether the export is callable.
 */
const isFlightEncoder = (value) => Predicate.isFunction(value);
const { renderToPipeableStream } = Schema.decodeUnknownSync(
  Schema.Struct({ renderToPipeableStream: Schema.declare(isFlightEncoder) }),
)(await import("next/dist/compiled/react-server-dom-webpack/server.node.js"));
const decodeInput = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ search: Schema.optionalKey(Schema.String), text: Schema.String }),
  ),
);
let input = "";
stdin.setEncoding("utf-8");
stdin.on("data", (chunk) => {
  input += String(chunk);
});
stdin.on("end", () => {
  const { search = "", text } = decodeInput(input);
  const data = { p: false, r: text, v: null };
  // A refresh waits for every segment of the tree, the page's and the head's too: an absent one never commits.
  const empty = { p: false, r: "", v: null };
  const page = { d: empty, s: "__PAGE__" };
  const root = { c: new Map([["children", page]]), d: data, s: "" };
  renderToPipeableStream(
    { b: "", i: false, q: search, S: false, t: { h: empty, t: root } },
    {},
  ).pipe(stdout);
});
