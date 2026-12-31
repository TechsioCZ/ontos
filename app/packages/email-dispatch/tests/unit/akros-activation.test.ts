import { Option, Redacted } from 'effect';
import { expect, test } from 'effect-rstest';
import { akrosActivationEmail, akrosActivationPreview } from '../../src/akros-activation.ts';

const origin = 'https://obchod.example.cz';
const sentAt = 1_799_017_200_000;

test('český náhled AKROS neobsahuje odkaz ani údaje o zákazníkovi', () => {
  const { html, subject } = akrosActivationPreview(origin, sentAt);
  expect(subject).toBe('AKROS: Nastavte si heslo pro nový e-shop');
  expect(html).toContain(`${origin}/akros/aktivace-uctu.jpg`);
  expect(html).toContain('7 dní');
  expect(html).not.toContain('href=');
  expect(html).not.toContain('{{');
});

test('zpráva má stejný soukromý odkaz v obou verzích a sedm celých dní platnosti', () => {
  const url = `${origin}/aktivace?x=1&y=2`;
  const message = Option.getOrThrow(akrosActivationEmail(origin, sentAt, Redacted.make(url)));
  expect(message.expiresAt - sentAt).toBe(604_800_000);
  expect(Redacted.value(message.html)).toContain('href="https://obchod.example.cz/aktivace?x=1&amp;y=2"');
  expect(Redacted.value(message.text)).toContain(url);
  expect(Redacted.value(message.text)).toContain('11. 1. 2027');
  expect(JSON.stringify(message)).not.toContain('/aktivace?');
  expect(Option.isNone(akrosActivationEmail(origin, sentAt, Redacted.make('https://jinde.example.cz/aktivace')))).toBe(
    true,
  );
});
