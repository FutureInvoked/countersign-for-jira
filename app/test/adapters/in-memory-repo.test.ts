import { InMemoryRepo } from "../../src/adapters/in-memory-repo";
import { runRepoContract } from "./repo.contract";

runRepoContract("InMemoryRepo", () => new InMemoryRepo());
