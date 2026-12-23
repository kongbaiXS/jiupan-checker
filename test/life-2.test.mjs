import test from 'node:test';
import { lives } from './life.mjs';

test('随机多步模拟 2', () => lives(20, 40));
