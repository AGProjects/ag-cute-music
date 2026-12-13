// The player's server on the LAN (src/server.ts), as android/.../PlayerServer.kt: a small HTTP/1.1 server
// (Network.framework). Each request goes to JavaScript (PlayerServerRequest: id, method, path, body, remote) and is
// answered from there (respond), or kept open as an event stream (openStream, then send); a stream closed by the
// other side: PlayerServerClosed; the listener itself gone (iOS: the app suspended): PlayerServerLost. A file (a
// song of the queue handed over to another player): respondFile streams it from here (a file: the app's folder, a
// folder picked, the saved songs), with its Range.

#import <Network/Network.h>
#import <React/RCTBridgeModule.h>
#import <React/RCTEventEmitter.h>

@interface AGPlayerServer : RCTEventEmitter <RCTBridgeModule>
@end

@implementation AGPlayerServer {
  nw_listener_t _listener;
  dispatch_queue_t _queue;
  NSMutableDictionary<NSNumber *, nw_connection_t> *_pending;
  NSMutableDictionary<NSNumber *, nw_connection_t> *_streams;
  NSMutableDictionary<NSNumber *, NSString *> *_ranges;
  NSInteger _next;
  BOOL _observed;
}

RCT_EXPORT_MODULE(PlayerServer)

+ (BOOL)requiresMainQueueSetup {
  return NO;
}

- (instancetype)init {
  if ((self = [super init])) {
    _queue = dispatch_queue_create("com.agprojects.cutemusic.playerserver", DISPATCH_QUEUE_SERIAL);
    _pending = [NSMutableDictionary new];
    _streams = [NSMutableDictionary new];
    _ranges = [NSMutableDictionary new];
    _next = 1;
  }
  return self;
}

- (NSArray<NSString *> *)supportedEvents {
  return @[ @"PlayerServerRequest", @"PlayerServerClosed", @"PlayerServerLost" ];
}

- (void)startObserving {
  _observed = YES;
}

- (void)stopObserving {
  _observed = NO;
}

- (void)emit:(NSString *)name body:(NSDictionary *)body {
  if (_observed) {
    [self sendEventWithName:name body:body];
  }
}

static nw_listener_t makeListener(int port) {
  nw_parameters_t parameters =
      nw_parameters_create_secure_tcp(NW_PARAMETERS_DISABLE_PROTOCOL, NW_PARAMETERS_DEFAULT_CONFIGURATION);
  nw_parameters_set_reuse_local_address(parameters, true);
  char text[8];
  snprintf(text, sizeof(text), "%d", port);
  return nw_listener_create_with_port(text, parameters);
}

RCT_EXPORT_METHOD(start:(double)port resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject) {
  dispatch_async(_queue, ^{
    if (self->_listener) {
      resolve(@(nw_listener_get_port(self->_listener)));
      return;
    }
    [self listen:(int)port fallback:YES resolve:resolve reject:reject];
  });
}

- (void)listen:(int)port fallback:(BOOL)fallback resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  nw_listener_t listener = makeListener(port);
  if (!listener) {
    if (fallback) {
      [self listen:0 fallback:NO resolve:resolve reject:reject];
    } else {
      reject(@"server", @"cannot listen", nil);
    }
    return;
  }
  __block BOOL answered = NO;
  nw_listener_set_queue(listener, _queue);
  nw_listener_set_state_changed_handler(listener, ^(nw_listener_state_t state, nw_error_t error) {
    if (state == nw_listener_state_ready && !answered) {
      answered = YES;
      self->_listener = listener;
      resolve(@(nw_listener_get_port(listener)));
    } else if (state == nw_listener_state_failed && !answered) {
      answered = YES;
      nw_listener_cancel(listener);
      if (fallback) {
        [self listen:0 fallback:NO resolve:resolve reject:reject];
      } else {
        reject(@"server", @"cannot listen", nil);
      }
    } else if ((state == nw_listener_state_failed || state == nw_listener_state_cancelled) && answered &&
               self->_listener == listener) {
      // gone while it served: iOS takes a suspended app's listening socket away (the app in the background,
      // nothing playing); JavaScript listens again when the app is back (server.ts relisten: start)
      if (state == nw_listener_state_failed) {
        nw_listener_cancel(listener);
      }
      self->_listener = nil;
      [self emit:@"PlayerServerLost" body:@{@"error" : error ? @(nw_error_get_error_code(error)) : @0}];
    }
  });
  nw_listener_set_new_connection_handler(listener, ^(nw_connection_t connection) {
    [self accept:connection];
  });
  nw_listener_start(listener);
}

- (void)accept:(nw_connection_t)connection {
  nw_connection_set_queue(connection, _queue);
  nw_connection_start(connection);
  [self read:connection data:[NSMutableData new]];
}

static NSString *remoteOf(nw_connection_t connection) {
  nw_endpoint_t endpoint = nw_connection_copy_endpoint(connection);
  if (!endpoint || nw_endpoint_get_type(endpoint) != nw_endpoint_type_address) {
    return @"";
  }
  char *address = nw_endpoint_copy_address_string(endpoint);
  NSString *text = address ? [NSString stringWithUTF8String:address] : @"";
  free(address);
  return text;
}

// Read till the headers end, then the body (Content-Length); then to JavaScript
- (void)read:(nw_connection_t)connection data:(NSMutableData *)data {
  nw_connection_receive(connection, 1, 65536, ^(dispatch_data_t content, nw_content_context_t context, bool complete, nw_error_t error) {
    if (content) {
      [data appendData:(NSData *)content];
    }
    NSRange end = [data rangeOfData:[@"\r\n\r\n" dataUsingEncoding:NSASCIIStringEncoding] options:0 range:NSMakeRange(0, data.length)];
    if (end.location == NSNotFound) {
      if (error || complete || data.length > 65536) {
        nw_connection_cancel(connection);
      } else {
        [self read:connection data:data];
      }
      return;
    }
    NSString *head = [[NSString alloc] initWithData:[data subdataWithRange:NSMakeRange(0, end.location)]
                                           encoding:NSISOLatin1StringEncoding];
    NSArray<NSString *> *lines = [head componentsSeparatedByString:@"\r\n"];
    NSArray<NSString *> *first = [lines.firstObject componentsSeparatedByString:@" "];
    NSUInteger length = 0;
    NSString *range = nil;
    for (NSString *line in lines) {
      NSRange colon = [line rangeOfString:@":"];
      if (colon.location == NSNotFound) {
        continue;
      }
      NSString *name = [[line substringToIndex:colon.location] lowercaseString];
      NSString *value = [[line substringFromIndex:colon.location + 1]
          stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceCharacterSet]];
      if ([name isEqualToString:@"content-length"]) {
        length = (NSUInteger)[value integerValue];
      } else if ([name isEqualToString:@"range"]) {
        range = value;
      }
    }
    NSUInteger start = end.location + 4;
    if (data.length - start < MIN(length, (NSUInteger)1 << 20) && !(error || complete)) {
      [self read:connection data:data];
      return;
    }
    if (first.count < 2) {
      nw_connection_cancel(connection);
      return;
    }
    NSData *bodyData = [data subdataWithRange:NSMakeRange(start, MIN(length, data.length - start))];
    NSString *body = [[NSString alloc] initWithData:bodyData encoding:NSUTF8StringEncoding] ?: @"";
    NSNumber *key = @(self->_next++);
    self->_pending[key] = connection;
    if (range) {
      self->_ranges[key] = range;
    }
    [self emit:@"PlayerServerRequest"
          body:@{@"id" : key, @"method" : first[0], @"path" : first[1], @"body" : body, @"remote" : remoteOf(connection)}];
  });
}

static NSString *reason(int status) {
  switch (status) {
    case 200: return @"OK";
    case 400: return @"Bad Request";
    case 403: return @"Forbidden";
    case 404: return @"Not Found";
    default: return @"Error";
  }
}

static dispatch_data_t dataOf(NSData *data) {
  return dispatch_data_create(data.bytes, data.length, nil, DISPATCH_DATA_DESTRUCTOR_DEFAULT);
}

RCT_EXPORT_METHOD(respond:(double)identifier status:(double)status type:(NSString *)type body:(NSString *)body) {
  dispatch_async(_queue, ^{
    NSNumber *key = @((NSInteger)identifier);
    [self->_ranges removeObjectForKey:key];
    nw_connection_t connection = self->_pending[key];
    if (!connection) {
      return;
    }
    [self->_pending removeObjectForKey:key];
    NSData *bytes = [body dataUsingEncoding:NSUTF8StringEncoding];
    NSString *head = [NSString stringWithFormat:@"HTTP/1.1 %d %@\r\nContent-Type: %@\r\nContent-Length: %lu\r\nConnection: close\r\n\r\n",
                                                (int)status, reason((int)status), type, (unsigned long)bytes.length];
    NSMutableData *all = [[head dataUsingEncoding:NSISOLatin1StringEncoding] mutableCopy];
    [all appendData:bytes];
    nw_connection_send(connection, dataOf(all), NW_CONNECTION_FINAL_MESSAGE_CONTEXT, true, ^(nw_error_t error) {
      nw_connection_cancel(connection);
    });
  });
}

RCT_EXPORT_METHOD(respondFile:(double)identifier uri:(NSString *)uri type:(NSString *)type) {
  dispatch_async(_queue, ^{
    NSNumber *key = @((NSInteger)identifier);
    nw_connection_t connection = self->_pending[key];
    NSString *range = self->_ranges[key];
    [self->_ranges removeObjectForKey:key];
    if (!connection) {
      return;
    }
    [self->_pending removeObjectForKey:key];
    NSString *path = [uri hasPrefix:@"file://"] ? [NSURL URLWithString:uri].path : uri;
    // (mapped, not read: the network stack takes it as it can, its own flow control; no pump of ours to stall)
    NSError *error;
    NSData *mapped = [path hasPrefix:@"/"] ? [NSData dataWithContentsOfFile:path options:NSDataReadingMappedIfSafe
                                                                       error:&error] : nil;
    unsigned long long size = mapped.length;
    if (!size) {
      NSLog(@"[PlayerServer] %@: %@", path, mapped ? @"empty" : error.localizedDescription ?: @"not a file");
      [self finish:connection head:@"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"];
      return;
    }
    unsigned long long start = 0, end = size - 1;
    BOOL partial = NO;
    if ([range hasPrefix:@"bytes="]) {
      NSArray<NSString *> *parts =
          [[[range substringFromIndex:6] componentsSeparatedByString:@","].firstObject componentsSeparatedByString:@"-"];
      NSString *first = parts.firstObject ?: @"";
      NSString *last = parts.count > 1 ? parts[1] : @"";
      if (first.length) {
        start = (unsigned long long)first.longLongValue;
        end = last.length ? MIN((unsigned long long)last.longLongValue, size - 1) : size - 1;
      } else if (last.length) {
        unsigned long long tail = (unsigned long long)last.longLongValue;
        start = tail < size ? size - tail : 0;
      }
      partial = YES;
      if (start >= size || start > end) {
        NSLog(@"[PlayerServer] %@: range %@ past its %llu bytes", path.lastPathComponent, range, size);
        [self finish:connection
                head:[NSString stringWithFormat:@"HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */%llu\r\n"
                                                 @"Content-Length: 0\r\nConnection: close\r\n\r\n", size]];
        return;
      }
    }
    unsigned long long length = end - start + 1;
    NSMutableString *head = [NSMutableString stringWithString:partial ? @"HTTP/1.1 206 Partial Content\r\n" : @"HTTP/1.1 200 OK\r\n"];
    [head appendFormat:@"Content-Type: %@\r\nAccept-Ranges: bytes\r\nConnection: close\r\nContent-Length: %llu\r\n", type, length];
    if (partial) {
      [head appendFormat:@"Content-Range: bytes %llu-%llu/%llu\r\n", start, end, size];
    }
    [head appendString:@"\r\n"];
    NSLog(@"[PlayerServer] sending %@: bytes %llu-%llu of %llu", path.lastPathComponent, start, end, size);
    // the head and the body as one message, the final one: a message waits for the one before it to be complete,
    // so a head sent on its own (not complete) held the body back (the last bytes, or all of them, never sent).
    // The body: the mapped bytes themselves, kept mapped until the stack is done with them
    dispatch_data_t body = dispatch_data_create((const char *)mapped.bytes + start, (size_t)length, self->_queue, ^{
      [mapped length];
    });
    dispatch_data_t all = dispatch_data_create_concat(dataOf([head dataUsingEncoding:NSISOLatin1StringEncoding]), body);
    CFAbsoluteTime began = CFAbsoluteTimeGetCurrent();
    nw_connection_send(connection, all, NW_CONNECTION_FINAL_MESSAGE_CONTEXT, true, ^(nw_error_t error) {
      if (error) {
        NSLog(@"[PlayerServer] %@: sending failed: error %d", path.lastPathComponent, nw_error_get_error_code(error));
      } else {
        NSLog(@"[PlayerServer] %@: %llu bytes sent in %.1f s", path.lastPathComponent, length,
              CFAbsoluteTimeGetCurrent() - began);
      }
      nw_connection_cancel(connection);
    });
  });
}

// A response with no body, then the connection closed
- (void)finish:(nw_connection_t)connection head:(NSString *)head {
  nw_connection_send(connection, dataOf([head dataUsingEncoding:NSISOLatin1StringEncoding]),
                     NW_CONNECTION_FINAL_MESSAGE_CONTEXT, true, ^(nw_error_t error) {
                       nw_connection_cancel(connection);
                     });
}

RCT_EXPORT_METHOD(openStream:(double)identifier) {
  dispatch_async(_queue, ^{
    NSNumber *key = @((NSInteger)identifier);
    nw_connection_t connection = self->_pending[key];
    if (!connection) {
      return;
    }
    [self->_pending removeObjectForKey:key];
    self->_streams[key] = connection;
    NSString *head = @"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n";
    nw_connection_send(connection, dataOf([head dataUsingEncoding:NSISOLatin1StringEncoding]),
                       NW_CONNECTION_DEFAULT_MESSAGE_CONTEXT, false, ^(nw_error_t error) {
                         if (error) {
                           [self closed:key];
                         }
                       });
    [self watch:connection key:key];
  });
}

// The other side gone: its input ends (or fails)
- (void)watch:(nw_connection_t)connection key:(NSNumber *)key {
  nw_connection_receive(connection, 1, 4096, ^(dispatch_data_t content, nw_content_context_t context, bool complete, nw_error_t error) {
    if (error || complete) {
      [self closed:key];
    } else {
      [self watch:connection key:key];
    }
  });
}

RCT_EXPORT_METHOD(send:(double)identifier text:(NSString *)text) {
  dispatch_async(_queue, ^{
    NSNumber *key = @((NSInteger)identifier);
    nw_connection_t connection = self->_streams[key];
    if (!connection) {
      return;
    }
    nw_connection_send(connection, dataOf([text dataUsingEncoding:NSUTF8StringEncoding]),
                       NW_CONNECTION_DEFAULT_MESSAGE_CONTEXT, false, ^(nw_error_t error) {
                         if (error) {
                           [self closed:key];
                         }
                       });
  });
}

- (void)closed:(NSNumber *)key {
  // (on _queue)
  nw_connection_t connection = _streams[key];
  if (!connection) {
    return;
  }
  [_streams removeObjectForKey:key];
  nw_connection_cancel(connection);
  [self emit:@"PlayerServerClosed" body:@{@"id" : key}];
}

RCT_EXPORT_METHOD(stop) {
  dispatch_async(_queue, ^{
    if (self->_listener) {
      nw_listener_cancel(self->_listener);
      self->_listener = nil;
    }
    for (NSNumber *key in self->_streams.allKeys) {
      [self closed:key];
    }
    for (nw_connection_t connection in self->_pending.allValues) {
      nw_connection_cancel(connection);
    }
    [self->_pending removeAllObjects];
  });
}

@end
