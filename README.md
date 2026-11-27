# Friends Laundry & Dry Cleaners - Laundry Flow Management System

A high-performance laundry and dry cleaning operations management application for **Friends Laundry & Dry Cleaners (फ्रेंड्स लॉन्ड्री अँड ड्राय क्लीनर्स)**. Built with React, TypeScript, Tailwind CSS, Express, SQLite WAL, and Cloud Firestore.

## 🌟 Key Features

- **Shop Branch Segregation (शॉप-वाईज ऑपरेशन्स)**:
  - Supports all 4 main branches:
    1. **Warje (Main Branch)** - Shop No. 7, Prestige Point, Atul Nagar Phase 1, Warje, Pune.
    2. **Kothrud Branch** - Shop No. 3, Swapnamandir Society, Paud Road, Kothrud, Pune.
    3. **Karve Nagar Branch** - Shop No. 12, Rahul Complex, Near Cummins College, Karve Nagar, Pune.
    4. **Bavdhan Branch** - Shop No. 5, Crystal Empire, Near Chandani Chowk, NDA Road, Bavdhan, Pune.
  - Shop-wise isolated and combined views for **Due Orders (बाकी रक्कम)**, **Orders List**, **Dashboard Metrics**, and **Customer Directory**.

- **Due Payments & Ledger Management**:
  - Full tracking of customer balances, partial cash/UPI/card collections, outstanding invoices, and printable receipts.

- **Delivery Boy Mobile Workspace**:
  - Order assignment, GPS routing, delivery confirmation, partial payment collections, real-time invoice generation, and WhatsApp billing.

- **Dual-Persistence Architecture**:
  - High-speed local **SQLite with Write-Ahead Logging (WAL)** for instant offline-first operations.
  - Continuous automatic cloud sync with **Cloud Firestore** ensuring zero data loss across reboots.

- **Responsive & Sturdy Mobile Layout**:
  - Slide-out Options Menu Drawer (`OptionsMenuDrawer`).
  - Rock-solid zero-wobble viewport (`touch-action: pan-y`, `overscroll-behavior-x: none`).
  - Fixed mobile bottom navigation.

## 🚀 Getting Started

```bash
# 1. Install dependencies
npm install

# 2. Run development server (runs on port 3000)
npm run dev

# 3. Build for production
npm run build
npm start
```
