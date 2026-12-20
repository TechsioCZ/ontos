// expect-count: 6
import { it as check, test } from 'effect-rstest';
import * as suite from 'effect-rstest';
import { it as rawIt, test as rawTest } from '@rstest/core';
import { test as nodeTest } from 'node:test';

test('plain callback', async () => {});
check.live('live callback', async () => {});
suite.test.each([1])('parameterized callback', async () => {});
rawTest('raw callback', async () => {});
rawIt('aliased raw it callback', async () => {});
nodeTest('node callback', async () => {});
