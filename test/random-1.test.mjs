import test from 'node:test';
import { rounds } from './random.mjs';

test('38 随机真删，第 1 到 50 轮', () => rounds(0, 50));
