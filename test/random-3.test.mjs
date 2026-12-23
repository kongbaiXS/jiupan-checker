import test from 'node:test';
import { rounds } from './random.mjs';

test('38 随机真删，第 101 到 150 轮', () => rounds(100, 150));
