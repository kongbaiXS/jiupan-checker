import test from 'node:test';
import { rounds } from './random.mjs';

test('38 random real deletion, rounds 151 to 200', () => rounds(150, 200));
