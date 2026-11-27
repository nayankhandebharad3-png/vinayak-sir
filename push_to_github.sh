#!/usr/bin/env bash
# Helper script to push latest commits to GitHub repository: https://github.com/pratikkhajinkar/Laundry_app.git
set -e

TOKEN="$1"

if [ -z "$TOKEN" ]; then
  echo "Usage: ./push_to_github.sh <YOUR_GITHUB_PERSONAL_ACCESS_TOKEN>"
  echo "Example: ./push_to_github.sh ghp_xxxxxxxxxxxxxxxxxxxx"
  exit 1
fi

echo "Pushing latest commits to https://github.com/pratikkhajinkar/Laundry_app.git (branch: main)..."
git push "https://${TOKEN}@github.com/pratikkhajinkar/Laundry_app.git" main

echo "✅ Successfully pushed to GitHub!"
