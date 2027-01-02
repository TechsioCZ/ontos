import { Console, Effect, Layer, Logger, Tracer } from 'effect';
import { HttpClient, HttpClientResponse, HttpRouter, HttpServerResponse } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { CurrentRequestEvidence } from '../../src/http/request-evidence.ts';
import { observeClient, ServingModule } from '../../src/observability/request-diagnostics.ts';
import { requestTelemetryMiddleware } from '../../src/observability/request-telemetry.ts';
import { redactingRuntimeLoggers } from '../../src/observability/runtime-loggers.ts';

it.effect('projects failures only to the local request console, including failed authenticated relay calls', () =>
  Effect.gen(function* verifyDiagnostics() {
    const errors: string[] = [];
    const info: string[] = [];
    const ids: string[] = [];
    const record = <Line>(line: Line) => {
      errors.push(JSON.stringify(line));
    };
    const client = HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, new Response('secret-body', { status: 502 }))),
    ).pipe(HttpClient.filterStatusOk);
    const remember = Effect.gen(function* rememberEvidence() {
      const evidence = yield* CurrentRequestEvidence;
      if (evidence !== null) {
        ids.push(evidence.requestId);
      }
    });
    const capture = {};
    const { dispose, handler } = HttpRouter.toWebHandler(
      Layer.mergeAll(
        requestTelemetryMiddleware,
        Logger.layer(redactingRuntimeLoggers),
        Layer.succeed(ServingModule, 'shell-super-app'),
        Layer.succeed(Tracer.Tracer, Tracer.make({ span: (options) => observeClient(new Tracer.NativeSpan(options)) })),
        Layer.succeed(
          Console.Console,
          Object.assign(capture, yield* Console.Console, {
            error: record,
            log: (...args: readonly unknown[]) => {
              info.push(JSON.stringify(args));
            },
            warn: record,
          }),
        ),
        HttpRouter.add(
          'GET',
          '/module-api/party-registry/customers/:id',
          remember.pipe(Effect.andThen(Effect.fail(Object.assign(new Error('secret-body'), { code: 'REFUSED' })))),
        ),
        HttpRouter.add(
          'GET',
          '/shell-super-app-api/gateway-context',
          remember.pipe(Effect.andThen(Effect.die(new TypeError('secret-defect')))),
        ),
        HttpRouter.add(
          'GET',
          '/relay',
          remember.pipe(
            Effect.andThen(
              client.get('https://private.invalid/module-api/party-registry/customers?secret-query', {
                headers: { authorization: 'Bearer secret-token' },
              }),
            ),
            Effect.as(HttpServerResponse.empty()),
          ),
        ),
        HttpRouter.add(
          'GET',
          '/warn',
          remember.pipe(
            Effect.andThen(
              Effect.logWarning('warning', { headers: { 'x-private': 'secret-header' } }).pipe(
                Effect.annotateLogs('cookie', 'secret-cookie'),
              ),
            ),
            Effect.as(HttpServerResponse.empty({ status: 409 })),
          ),
        ),
        HttpRouter.add('GET', '/interrupt', Effect.interrupt),
      ),
    );
    try {
      for (const path of [
        '/module-api/party-registry/customers/42',
        '/shell-super-app-api/gateway-context',
        '/relay',
        '/warn',
        '/interrupt',
      ]) {
        yield* Effect.promise(() =>
          handler(
            new Request(`https://private.invalid${path}?secret-query`, {
              headers: {
                authorization: 'Bearer secret',
                cookie: 'token=secret-cookie; ontos-device=3f0c8f0e-6a3a-4b53-9d0e-2f6f1f1c9a11',
                'user-agent': 'Mozilla/5.0 Linux Firefox/123',
                'x-api-key': 'secret-key',
                'x-correlation-id': 'support-42',
                'x-forwarded-for': '192.0.2.8',
                'x-private': 'secret-header',
                'x-real-ip': '192.0.2.7',
              },
            }),
          ),
        );
      }
    } finally {
      yield* Effect.promise(dispose);
    }
    expect([...errors, ...info].join(' ')).not.toMatch(
      /secret|headers|authorization|cookie|Bearer|private.invalid|x-private|x-api-key|192\.0\.2\.8|3f0c8f0e/iu,
    );
    expect(info.join(' ')).not.toMatch(/192\.0\.2\.7|Mozilla/u);
    expect(errors).toHaveLength(4);
    for (const [index, id] of ids.entries()) {
      expect(errors[index]).toContain(id);
      expect(errors[index]).toContain('192.0.2.7');
      expect(errors[index]).toContain('Mozilla/5.0 Linux Firefox/123');
      expect(errors[index]).toContain('support-42');
    }
    expect(errors[0]).toContain('customers/:id');
    expect(errors[0]).toContain('REFUSED');
    expect(errors[1]).toContain('TypeError');
    expect(errors[2]).toContain('"targetStatus":502');
    expect(errors[2]).toContain('"targetModule":"party-registry"');
    expect(errors[2]).toMatch(/"targetDurationMs":\d/u);
    expect(errors[3]).toContain('"status":409');
  }),
);
