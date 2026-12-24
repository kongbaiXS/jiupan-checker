import test from 'node:test';
import { lives } from './life.mjs';

test('random multi-step simulation 4', () => lives(60, 80));
