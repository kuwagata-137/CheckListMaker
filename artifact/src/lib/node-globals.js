// Buffer と process を、ブラウザ用の部品で用意する（esbuild の inject で使う）
import { Buffer } from 'buffer';
import process from 'process';
export { Buffer, process };
