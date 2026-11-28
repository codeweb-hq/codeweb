// Discord relay bot. Has its OWN log, called by a handful of in-file functions.
const channel = { send: (text) => text };
const logger = { log: (text) => text };

function log(text) {
  return channel.send('[bot] ' + text);
}

function onReady() {
  log('ready');
}

function onMessage(message) {
  logger.log('raw message');
  console.log(message);
  log('message ' + message.id);
}

function onError(error) {
  log('error ' + error.message);
}

export function start() {
  onReady();
  return { onMessage, onError };
}

log('module loaded');
