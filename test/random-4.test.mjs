import test from 'node:test';
import { rounds } from './random.mjs';

test('38 随机真删，第 151 到 200 轮', () => rounds(150, 200));
