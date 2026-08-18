// ExceptionCatcher.m - see ExceptionCatcher.h
#import "ExceptionCatcher.h"

void DSHRunCatching(void (^block)(void), void (^onException)(NSException *_Nonnull)) {
  @try {
    block();
  } @catch (NSException *exception) {
    onException(exception);
  }
}
