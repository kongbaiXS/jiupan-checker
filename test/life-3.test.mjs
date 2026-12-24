import test from 'node:test';
import { lives } from './life.mjs';

test('random multi-step simulation 3', () => lives(40, 60));
