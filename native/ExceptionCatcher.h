// ExceptionCatcher.h - bridge so Swift can survive NSException-raising
// AVFoundation calls (installTap raises on audio-device edge cases instead
// of throwing a Swift error). Declared as plain C with ObjC block params;
// compiled as Objective-C so the @try/@catch works.

#import <Foundation/Foundation.h>

/**
 * Run block inside @try/@catch. On an NSException, onException is invoked
 * with it (main thread, synchronous).
 */
void DSHRunCatching(void (^_Nonnull block)(void), void (^_Nonnull onException)(NSException *_Nonnull));
