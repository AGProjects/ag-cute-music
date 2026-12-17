// The knob's detents on iOS (src/haptics.ts), as android/.../Haptics.kt: a crisp (rigid) impact per notch, a heavy
// one at its ends (a selection tick was too faint to feel under a moving finger); the generators prepared when a
// turn starts, so the first notch is not late. blocked(): why nothing can be felt now, for the logs.

#import <AVFoundation/AVFoundation.h>
#import <CoreHaptics/CoreHaptics.h>
#import <React/RCTBridgeModule.h>
#import <UIKit/UIKit.h>

@interface AGHaptics : NSObject <RCTBridgeModule>
@end

@implementation AGHaptics {
    UIImpactFeedbackGenerator *_notch;
    UIImpactFeedbackGenerator *_end;
}

RCT_EXPORT_MODULE(Haptics)

+ (BOOL)requiresMainQueueSetup
{
    return NO;
}

- (dispatch_queue_t)methodQueue
{
    return dispatch_get_main_queue();
}

- (void)generators
{
    if (!_notch) {
        _notch = [[UIImpactFeedbackGenerator alloc] initWithStyle:UIImpactFeedbackStyleRigid];
        _end = [[UIImpactFeedbackGenerator alloc] initWithStyle:UIImpactFeedbackStyleHeavy];
    }
}

RCT_EXPORT_METHOD(prepare)
{
    [self generators];
    [_notch prepare];
    [_end prepare];
}

RCT_EXPORT_METHOD(tick)
{
    [self generators];
    [_notch impactOccurredWithIntensity:0.8];
    [_notch prepare];
}

RCT_EXPORT_METHOD(stop)
{
    [self generators];
    [_end impactOccurred];
    [_end prepare];
}

// '' when haptics can be felt, as far as an app can tell (System Haptics off in Settings cannot be read)
RCT_EXPORT_METHOD(blocked:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    AVAudioSession *session = AVAudioSession.sharedInstance;
    NSString *why = @"";
    if (!CHHapticEngine.capabilitiesForHardware.supportsHaptics) {
        why = @"this device has no haptics";
    } else if (NSProcessInfo.processInfo.lowPowerModeEnabled) {
        why = @"Low Power Mode is on";
    } else if ([session.category isEqualToString:AVAudioSessionCategoryPlayAndRecord] &&
               !session.allowHapticsAndSystemSoundsDuringRecording) {
        why = @"the audio session is recording";
    }
    resolve(why);
}

@end
