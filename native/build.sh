#!/usr/bin/env bash
# Build the macOS native speech-capture helper for dsh-audio-input.
# Requires the macOS SDK (Xcode or Command Line Tools). Output: native/bin/dsh-audio-speech
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p bin
swiftc -O -swift-version 5 \
  -target arm64-apple-macosx14.0 \
  -o bin/dsh-audio-speech \
  SpeechCapture.swift
echo "built $(pwd)/bin/dsh-audio-speech"
