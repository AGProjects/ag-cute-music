cmake_minimum_required(VERSION 3.18)
project(usbaudio C)

add_library(usbaudio SHARED usbstream.c)
target_link_libraries(usbaudio log)
# 16 KB pages (Android 15+ devices)
target_link_options(usbaudio PRIVATE "-Wl,-z,max-page-size=16384")
