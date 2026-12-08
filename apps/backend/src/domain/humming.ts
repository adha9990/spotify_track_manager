/** The recording could be decoded, but did not contain a usable melodic phrase. */
export class UnusableHummingError extends Error {}

export class HummingModelRequiredError extends Error {
  constructor(message = "請先安裝哼唱模型，再使用錄音找歌。") {
    super(message);
  }
}
