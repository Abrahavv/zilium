declare module "circomlibjs" {
  export interface PoseidonField {
    toObject(element: Uint8Array): bigint;
    toString(element: Uint8Array, radix?: number): string;
  }

  export interface PoseidonHasher {
    (inputs: ReadonlyArray<bigint | number | string>): Uint8Array;
    F: PoseidonField;
  }

  export function buildPoseidon(): Promise<PoseidonHasher>;
}
