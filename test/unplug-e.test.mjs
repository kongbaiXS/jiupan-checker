import test from 'node:test';
import { unplugEverywhere } from './unplug.mjs';

test('22 disconnecting the candidate drive at any step leaves no result', () => unplugEverywhere('E'));
