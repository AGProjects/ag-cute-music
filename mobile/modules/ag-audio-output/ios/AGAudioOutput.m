// Where the music plays on iOS (src/output.ts): Apple's route picker (the speaker, Bluetooth, AirPlay; Apple lets
// apps show it, not choose for the user) as a view (AGRoutePicker) or opened from ours (showPicker), and the name of
// the route now.

#import <AVFoundation/AVFoundation.h>
#import <AVKit/AVKit.h>
#import <UIKit/UIKit.h>
#import <React/RCTBridgeModule.h>
#import <React/RCTConvert.h>
#import <React/RCTViewManager.h>

@interface AGAudioOutput : NSObject <RCTBridgeModule>
@end

@implementation AGAudioOutput

RCT_EXPORT_MODULE(AudioOutput)

+ (BOOL)requiresMainQueueSetup
{
    return NO;
}

RCT_EXPORT_METHOD(current:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
{
    AVAudioSessionPortDescription *port = AVAudioSession.sharedInstance.currentRoute.outputs.firstObject;
    if (port == nil) {
        resolve([NSNull null]);
    } else if ([port.portType isEqualToString:AVAudioSessionPortBuiltInSpeaker] || [port.portType isEqualToString:AVAudioSessionPortBuiltInReceiver]) {
        resolve(@"Speaker");
    } else {
        resolve(port.portName);
    }
}

// Apple's route picker opened from a button of ours (the device sheet's "Choose its output…"): an AVRoutePickerView
// of our own, out of sight, its button pressed (Apple lets apps show the picker, never choose for the user)
RCT_EXPORT_METHOD(showPicker)
{
    dispatch_async(dispatch_get_main_queue(), ^{
        UIWindow *window = nil;
        for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
            if ([scene isKindOfClass:UIWindowScene.class] && scene.activationState == UISceneActivationStateForegroundActive) {
                for (UIWindow *w in ((UIWindowScene *)scene).windows) {
                    if (w.isKeyWindow) {
                        window = w;
                    }
                }
            }
        }
        if (!window) {
            return;
        }
        static AVRoutePickerView *picker;
        if (!picker) {
            picker = [[AVRoutePickerView alloc] initWithFrame:CGRectMake(-100, -100, 44, 44)];
            picker.prioritizesVideoDevices = NO;
            picker.alpha = 0.01;
        }
        if (picker.window != window) {
            [picker removeFromSuperview];
            [window addSubview:picker];
        }
        for (UIView *view in picker.subviews) {
            if ([view isKindOfClass:UIButton.class]) {
                [(UIButton *)view sendActionsForControlEvents:UIControlEventTouchUpInside];
                return;
            }
        }
    });
}

@end

@interface AGRoutePickerManager : RCTViewManager
@end

@implementation AGRoutePickerManager

RCT_EXPORT_MODULE(AGRoutePicker)

- (UIView *)view
{
    AVRoutePickerView *picker = [AVRoutePickerView new];
    picker.prioritizesVideoDevices = NO;
    return picker;
}

RCT_CUSTOM_VIEW_PROPERTY(color, UIColor, AVRoutePickerView)
{
    view.tintColor = json ? [RCTConvert UIColor:json] : defaultView.tintColor;
}

RCT_CUSTOM_VIEW_PROPERTY(activeColor, UIColor, AVRoutePickerView)
{
    view.activeTintColor = json ? [RCTConvert UIColor:json] : defaultView.activeTintColor;
}

@end
