import test from 'node:test';
import { rounds } from './random.mjs';

test('38 random real deletion, rounds 1 to 50', () => rounds(0, 50));
