import test from 'node:test';
import { lives } from './life.mjs';

test('random multi-step simulation 2', () => lives(20, 40));
