import test from 'node:test';
import { rounds } from './random.mjs';

test('38 random real deletion, rounds 101 to 150', () => rounds(100, 150));
