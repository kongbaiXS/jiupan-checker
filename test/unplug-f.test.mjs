import test from 'node:test';
import { unplugEverywhere } from './unplug.mjs';

test('22 disconnecting the reference drive at any step leaves no result', () => unplugEverywhere('F'));
