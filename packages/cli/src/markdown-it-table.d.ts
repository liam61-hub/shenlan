declare module 'markdown-it/lib/rules_block/table.mjs' {
  import type StateBlock from 'markdown-it/lib/rules_block/state_block.mjs';

  export default function table(state: StateBlock, start: number, end: number, silent: boolean): boolean;
}
