import test from 'node:test';
import { rounds } from './random.mjs';

test('38 random real deletion, rounds 51 to 100', () => rounds(50, 100));
