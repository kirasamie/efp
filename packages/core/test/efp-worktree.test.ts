import { expect } from "bun:test"
import { $ } from "bun"
import { Effect } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { AppProcess } from "@opencode/util/process"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { readEfpWorktree } from "../src/session/efp-worktree"
import { withEnv } from "./fixture/env"
import { initGit, initRepo } from "./fixture/git"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([FSUtil.node, AppProcess.node])))

it.live("records only the exact root and verified HEAD of the local worktree", () =>
  Effect.gen(function* () {
    const root = yield* tmpdirScoped()
    const nested = path.join(root.path, "nested")
    const revision = yield* Effect.promise(async () => {
      await initRepo(root.path)
      await fs.mkdir(nested)
      return (await $`git rev-parse HEAD`.cwd(root.path).quiet().text()).trim()
    })
    const fsUtil = yield* FSUtil.Service
    const processRunner = yield* AppProcess.Service
    const read = (directory: string) => readEfpWorktree(fsUtil, processRunner, directory)
    const actual = yield* withEnv({ GIT_WORK_TREE: nested, GIT_DIR: path.join(nested, "unrelated") }, () =>
      read(root.path),
    )
    expect(actual).toEqual({ repoId: createHash("sha256").update(root.path).digest("hex"), revision })
    expect(yield* read(nested)).toBeUndefined()
  }),
)

it.live("omits provenance for a worktree with an unborn HEAD", () =>
  Effect.gen(function* () {
    const root = yield* tmpdirScoped()
    yield* Effect.promise(() => initGit(root.path))
    const fsUtil = yield* FSUtil.Service
    const processRunner = yield* AppProcess.Service
    expect(yield* readEfpWorktree(fsUtil, processRunner, root.path)).toBeUndefined()
  }),
)
