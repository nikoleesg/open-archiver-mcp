import { AsyncLocalStorage } from "node:async_hooks";

// The OpenArchiver API key for the request being handled. Set by the HTTP transport
// when OPENARCHIVER_KEY_SOURCE=header; every API call made while handling that request
// (tool callbacks included) reads it from here instead of the environment.
export const requestApiKey = new AsyncLocalStorage<string>();
