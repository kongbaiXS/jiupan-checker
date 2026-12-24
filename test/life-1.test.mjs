import test from 'node:test';
import { lives } from './life.mjs';

test('random multi-step simulation 1', () => lives(0, 20));
