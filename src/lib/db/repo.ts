import {
  getDB,
  writeTransaction,
  DEFAULT_BOARD_ID,
  DEFAULT_PINNED_MODEL_IDS,
  defaultBoardSettings
} from "./schema";
import type {
  Board,
  BoardSettings,
  PromptNote,
  Chain,
  Sketch,
  AppSettings,
  ID
} from "./schema";

/** Read the single board without loading image blobs. Recover pending work
 * separately, once its owner releases the generation lock. */
export async function loadBoard(): Promise<{
  board: Board;
  chains: Chain[];
  sketches: Sketch[];
}> {
  return writeTransaction(["boards", "chains", "sketches"], async (tx) => {
    const boards = tx.objectStore("boards");
    const cards = tx.objectStore("sketches");
    const [stored, chains, allSketches] = await Promise.all([
      boards.get(DEFAULT_BOARD_ID),
      tx.objectStore("chains").index("boardId").getAll(DEFAULT_BOARD_ID),
      cards.getAll()
    ]);
    const board: Board = stored ?? {
      id: DEFAULT_BOARD_ID,
      name: "Board",
      createdAt: Date.now(),
      settings: defaultBoardSettings()
    };
    if (!stored || !board.settings.defaultModelPinsApplied) {
      board.settings.pinnedModelIds = [
        ...new Set([
          ...(board.settings.pinnedModelIds ?? []),
          ...DEFAULT_PINNED_MODEL_IDS
        ])
      ];
      board.settings.defaultModelPinsApplied = true;
      await boards.put(board);
    }
    const chainIds = new Set(chains.map((chain) => chain.id));
    const sketches = allSketches.filter((sketch) =>
      chainIds.has(sketch.chainId)
    );
    return { board, chains, sketches };
  });
}

// --- Board ---
export async function patchBoard(
  id: ID,
  updates: Partial<Omit<Board, "id" | "settings">> & {
    settings?: Partial<BoardSettings>;
  }
): Promise<void> {
  const { settings, ...fields } = structuredClone(updates);
  await writeTransaction(["boards"], async (tx) => {
    const board = await tx.store.get(id);
    if (!board) throw new Error("The board is no longer available.");
    await tx.store.put({
      ...board,
      ...fields,
      settings: { ...board.settings, ...settings }
    });
  });
}

/** Persist a single note without copying the reactive shelf on each input
 * or overwriting concurrent edits to unrelated notes. */
export async function patchPromptNote(
  boardId: ID,
  noteId: ID,
  updates: Partial<Pick<PromptNote, "name" | "text">>
): Promise<void> {
  await writeTransaction(["boards"], async (tx) => {
    const board = await tx.store.get(boardId);
    const note = board?.settings.promptNotes?.find(
      (item) => item.id === noteId
    );
    if (!board || !note)
      throw new Error("The prompt note is no longer available.");
    Object.assign(note, updates);
    await tx.store.put(board);
  });
}

// --- Chains ---
export async function saveChainCap(id: ID, cap: number | null): Promise<void> {
  await writeTransaction(["chains"], async (tx) => {
    const chain = await tx.store.get(id);
    if (!chain) throw new Error("The chain is no longer available.");
    await tx.store.put({ ...chain, chainCostCapUsd: cap });
  });
}

// --- Settings ---
export async function getAppSettings(): Promise<AppSettings | undefined> {
  return (await getDB()).get("settings", "app");
}
export async function saveAppSettings(s: AppSettings): Promise<void> {
  await (await getDB()).put("settings", s);
}
