import { parentPort } from "node:worker_threads";
import { parseImportRefs, type ExtractedImports, type ParseOptions } from "./import-refs.js";

/** A chunk of root files to parse; answered with one result per file, in order. */
export interface ImportRefsWorkerRequest {
  id: number;
  files: { fileName: string; text: string; parse: ParseOptions }[];
}

export interface ImportRefsWorkerResponse {
  id: number;
  results: ExtractedImports[];
}

parentPort?.on("message", (request: ImportRefsWorkerRequest) => {
  const response: ImportRefsWorkerResponse = {
    id: request.id,
    results: request.files.map((file) => parseImportRefs(file.fileName, file.text, file.parse)),
  };
  parentPort!.postMessage(response);
});
