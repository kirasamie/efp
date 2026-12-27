export * as FileMutation from "./file-mutation.js"

import { isUtf8 } from "node:buffer"
import { createHash } from "node:crypto"
import { makeGlobalNode, makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Schema } from "effect"
import { KeyedMutex } from "./effect/keyed-mutex.js"
import { FSUtil } from "@opencode/util/fs-util"
import { Bom } from "@opencode/util/bom"
import { Environment } from "./environment/index.js"
import type { Files } from "./environment/index.js"
import { FileAccess } from "./file-access.js"
import { AbsolutePath } from "./schema.js"

export type Target = Pick<FileAccess.Target, "absolute" | "resource" | "environment">

export interface WriteInput {
  readonly target: Target
  readonly content: string | Uint8Array
}

export interface TextWriteInput {
  readonly target: Target
  readonly content: string
  /** Approved raw-byte digest, null for a new file, omitted for calls without a preview. */
  readonly expected?: string | null
}

export interface WriteResult {
  readonly operation: "write"
  readonly target: string
  readonly resource: string
  readonly existed: boolean
}

export interface TextWriteResult extends WriteResult {
  readonly bom: boolean
}

export interface Interface {
  /**
   * Serialize a complete read/prepare/write mutation transaction by file. A typed path is located first, so it
   * names its machine when the text does.
   */
  readonly withLock: (
    targets: ReadonlyArray<Environment.Place | string>,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | Environment.Failed, R>
  readonly write: (input: WriteInput) => Effect.Effect<WriteResult, Environment.Failed>
  /** Add bytes to the end of a file, creating it when missing. */
  readonly append: (input: WriteInput) => Effect.Effect<WriteResult, Environment.Failed>
  /** Write text while retaining an existing UTF-8 BOM and emitting at most one BOM. */
  readonly writeTextPreservingBom: (
    input: TextWriteInput,
  ) => Effect.Effect<TextWriteResult, Environment.WrongKind | Environment.Failed>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/FileMutation") {}

export class InvalidUtf8Error extends Schema.TaggedError<InvalidUtf8Error>()("FileMutation.InvalidUtf8Error", {
  path: Schema.String,
}) {
  override get message() {
    return "file is not valid UTF-8. It was left unchanged because rewriting it as text would replace every byte that is not UTF-8 with U+FFFD; change it with a tool that preserves its bytes, or convert it to UTF-8 first"
  }
}

/** A stale preview is a filesystem failure, never permission to reapply it to the latest file. */
export class ApprovalConflict extends Environment.Failed {
  override get message() {
    return `File changed while awaiting approval: ${this.path}. Re-read the file and request approval for a new change.`
  }
}

/** Compare the original bytes, including BOM and line endings, independently of text decoding. */
function digest(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex")
}

/** Use the same bytes for the overwrite preview and the approval guard, including the original BOM. */
export const destinationSnapshot = Effect.fn("FileMutation.destinationSnapshot")(function* (target: Target) {
  const files = target.environment.files
  const entry = yield* files.stat(target.absolute).pipe(Effect.catchTag("Environment.NotFound", () => Effect.undefined))
  if (!entry) return
  const bytes = yield* readEditableBytes(files, target.absolute)
  return { text: new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes), revision: digest(bytes) }
})

/** Check an approved snapshot immediately before writes. Other processes do not share the host lock. */
export const verifyApproval = Effect.fn("FileMutation.verifyApproval")(function* (target: Target, expected: string | null) {
  const files = target.environment.files
  const conflict = (cause: unknown) => new ApprovalConflict({ path: target.resource, cause })
  const current = yield* files.read(target.absolute, expected === null ? { offset: 0, length: 3 } : undefined).pipe(
    Effect.catchTag("Environment.NotFound", () => Effect.undefined),
    Effect.mapError(conflict),
  )
  if (!current && expected === null) {
    // A dangling symlink is an entry too. The byte read follows it and would report a missing file.
    const entry = yield* files.stat(target.absolute).pipe(
      Effect.catchTag("Environment.NotFound", () => Effect.undefined),
      Effect.mapError(conflict),
    )
    if (!entry) return
  }
  if (!current || expected === null || digest(current.bytes) !== expected)
    return yield* conflict("The approved version is no longer current")
  return current.bytes
})

export const readText = Effect.fn("FileMutation.readText")(function* (files: Files, target: string) {
  return Bom.decodeBytes((yield* files.read(target)).bytes)
})

/** Derive both the preview and its revision from the same raw bytes. */
function reviewedText(bytes: Uint8Array) {
  return { ...Bom.decodeBytes(bytes), revision: digest(bytes) }
}

/** Capture a digest from the very read that supplies the approval preview. */
export const readReviewedText = Effect.fn("FileMutation.readReviewedText")(function* (files: Files, target: string) {
  return reviewedText((yield* files.read(target)).bytes)
})

/** Decoding invalid bytes would substitute U+FFFD for content about to be overwritten. */
const readEditableBytes = Effect.fnUntraced(function* (files: Files, target: string) {
  const { bytes } = yield* files.read(target)
  if (!isUtf8(bytes)) return yield* new InvalidUtf8Error({ path: target })
  return bytes
})

export const readEditableText = Effect.fn("FileMutation.readEditableText")(function* (files: Files, target: string) {
  return reviewedText(yield* readEditableBytes(files, target))
})

/** A missing file is a normal creation preview. Handle it inside the optional read span. */
export const readOptionalText = Effect.fn("FileMutation.readOptionalText")(function* (files: Files, target: string) {
  const bytes = yield* readEditableBytes(files, target).pipe(Effect.catchTag("Environment.NotFound", () => Effect.undefined))
  return bytes === undefined ? undefined : reviewedText(bytes)
})

export const syncTextBom = Effect.fn("FileMutation.syncTextBom")(function* (
  files: Files,
  target: string,
  bom: boolean,
) {
  const synced = Bom.syncBytes((yield* files.read(target)).bytes, bom)
  if (synced.bytes) yield* files.write(target, synced.bytes)
  return synced.text
})

/** Share transaction locks across Location graphs within the same host. */
export class TransactionLocks extends Context.Service<TransactionLocks, KeyedMutex.KeyedMutex<string>>()(
  "@opencode/FileMutation.TransactionLocks",
) {}

/** Filesystem requests and agent tools share the same host's lock table. */
export const transactionLocksNode = makeGlobalNode({
  service: TransactionLocks,
  layer: Layer.effect(TransactionLocks, KeyedMutex.make<string>()),
  deps: [],
})

/** Canonicalize aliases before acquiring a host-local transaction lock. */
export function transactionKey(target: Environment.Place) {
  return FileAccess.key({
    absolute: AbsolutePath.make(FSUtil.resolve(target.absolute)),
    environment: target.environment,
  })
}

/**
 * Mutation locking is host-local and serializes cooperating OpenCode
 * changes; external writes can still race.
 */
const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const access = yield* FileAccess.Service
    const transactionLocks = yield* TransactionLocks
    const locks = KeyedMutex.makeUnsafe<string>()
    const withLock: Interface["withLock"] = (targets) => (effect) =>
      Effect.gen(function* () {
        const places = yield* Effect.forEach(targets, (target) =>
          typeof target === "string" ? access.locate(target) : Effect.succeed(target),
        )
        return yield* [...new Set(places.map(transactionKey))]
          .sort()
          .reduceRight((result, file) => transactionLocks.withLock(file)(result), effect)
      })
    const withTargetLock =
      (target: Target) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        locks.withLock(FileAccess.key(target))(Effect.uninterruptible(effect))

    const writeResult = (target: Target, existed: boolean): WriteResult => ({
      operation: "write",
      target: target.absolute,
      resource: target.resource,
      existed,
    })

    const put = (input: WriteInput, store: "write" | "append") =>
      withTargetLock(input.target)(
        Effect.gen(function* () {
          const existed = yield* input.target.environment.files.stat(input.target.absolute).pipe(
            Effect.as(true),
            Effect.catchTag("Environment.NotFound", () => Effect.succeed(false)),
          )
          yield* input.target.environment.files[store](
            input.target.absolute,
            typeof input.content === "string" ? new TextEncoder().encode(input.content) : input.content,
          )
          return writeResult(input.target, existed)
        }),
      )

    const write = Effect.fn("FileMutation.write")((input: WriteInput) => put(input, "write"))

    const append = Effect.fn("FileMutation.append")((input: WriteInput) => put(input, "append"))

    const writeTextPreservingBom = Effect.fn("FileMutation.writeTextPreservingBom")((input: TextWriteInput) =>
      withTargetLock(input.target)(
        Effect.gen(function* () {
          const next = Bom.split(input.content)
          const current = input.expected !== undefined
            ? yield* verifyApproval(input.target, input.expected)
            : yield* input.target.environment.files.read(input.target.absolute, { offset: 0, length: 3 }).pipe(
                Effect.map((result) => result.bytes),
                Effect.catchTag("Environment.NotFound", () => Effect.undefined),
              )
          const bom = Boolean(current && Bom.has(current)) || next.bom
          yield* input.target.environment.files.write(
            input.target.absolute,
            new TextEncoder().encode(Bom.join(next.text, bom)),
          )
          return { ...writeResult(input.target, current !== undefined), bom }
        }),
      ),
    )

    return Service.of({ withLock, write, append, writeTextPreservingBom })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [FileAccess.node, transactionLocksNode] })

/**
 * Deferred until the corresponding integrations exist.
 */
// TODO: Publish watcher/file-edit events after watcher integration exists.
// TODO: Add snapshots / undo after snapshot design exists.
// TODO: Notify LSP and collect diagnostics after LSP runtime exists.
// TODO: Design multi-file transactions / rollback if patch needs atomic edits.
// Until then, edits are sequential and report partial application.
// TODO: Define crash recovery and idempotency for side effects between Tool.Called and durable settlement.
