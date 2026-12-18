# 🏨 Hotel Automation System

An automated hotel management system built with **Node.js and JavaScript ES Modules**, designed to manage daily hotel operations through a REST API.

The system processes hotel events and automates room allocation, booking management, guest communication, housekeeping, maintenance, and urgent hotel notices.

## 📌 Project Overview

Managing hotel operations involves coordinating multiple activities, including guest check-ins, room availability, housekeeping, maintenance requests, and customer communication.

This project automates these operations using an event-driven backend system that continuously monitors hotel events and makes decisions based on room availability, booking details, guest requirements, and operational deadlines.

## ✨ Key Features

### 1. Automated Room Allocation
- Assigns available and clean rooms to arriving guests.
- Considers room types and guest requirements.
- Supports room upgrades when a larger room is available.
- Handles special requirements such as step-free accessibility.
- Avoids unnecessary room reassignment.

### 2. Booking Management
- Processes new, updated, and cancelled bookings.
- Maintains booking information using a local cache.
- Handles incomplete or delayed booking information.
- Supports paginated booking retrieval.

### 3. Guest Communication
- Processes incoming guest messages.
- Classifies messages into relevant topics.
- Handles room problems, noise, refunds, lost property, safety concerns, and general questions.
- Applies escalation rules for refund requests and potential safety risks.

### 4. Housekeeping Automation
- Tracks room cleaning status.
- Schedules cleaning for vacant and dirty rooms.
- Prevents cleaning of occupied rooms.
- Tracks cleaning completion events.

### 5. Maintenance and Repairs
- Identifies reported room problems.
- Dispatches repair requests through the hotel API.
- Handles repair status and completion events.
- Accounts for repair availability and processing time.

### 6. Hotel Notice Management
- Processes unexpected operational notices.
- Extracts affected rooms and deadlines.
- Coordinates guest movement and room preparation.
- Prioritises time-sensitive operational requirements.

### 7. Reliability and Error Handling
- Handles API failures and temporary server errors.
- Implements retry and backoff strategies.
- Tracks event cursors and prevents duplicate event processing.
- Reconciles uncertain API responses.
- Handles incomplete booking reports and pagination failures.

## 🛠️ Tech Stack

| Technology | Purpose |
|---|---|
| Node.js | Backend runtime |
| JavaScript (ES Modules) | Application development |
| REST APIs | Hotel system integration |
| Fetch API | HTTP communication |
| dotenv / Environment Variables | Configuration and API key management |
| Vitest | Automated testing |
| Git & GitHub | Version control |

## 🏗️ Project Structure

```text
hotel-automation-system/
│
├── index.js
├── package.json
├── package-lock.json
├── vitest.config.js
├── .gitignore
│
├── src/
│   ├── api/
│   │   └── client.js
│   │
│   ├── bookings/
│   │   ├── cache.js
│   │   └── normalize.js
│   │
│   ├── messages/
│   │   └── classify.js
│   │
│   ├── notices/
│   │   └── parse.js
│   │
│   ├── rooms/
│   │   └── selection.js
│   │
│   ├── utils/
│   │   ├── lists.js
│   │   ├── log.js
│   │   └── time.js
│   │
│   ├── config.js
│   └── hotel.js
│
└── test/
    ├── allocation.integration.test.js
    ├── api.client.test.js
    ├── api.statuses.test.js
    ├── bookings.normalize.test.js
    ├── cleaning.integration.test.js
    ├── edge-cases.verification.test.js
    ├── events.integration.test.js
    ├── messages.classify.test.js
    ├── messages.repairs.integration.test.js
    ├── notices.integration.test.js
    ├── notices.parse.test.js
    ├── pagination.reply.verification.test.js
    ├── regression.critical.test.js
    └── rooms.selection.test.js
```

## ⚙️ Getting Started

### Prerequisites

- Node.js installed
- npm installed
- Git installed
- Access to the hotel REST API and a valid API key

### 1. Clone the Repository

```bash
git clone https://github.com/maneeshmkp/hotel-automation-system.git
```

### 2. Navigate to the Project

```bash
cd hotel-automation-system
```

### 3. Install Dependencies

```bash
npm install
```

### 4. Configure Environment Variables

Create a `.env` file in the project root and add the API configuration using the variable names expected by `src/config.js`.

Keep your API key private. Never commit the `.env` file to GitHub.

### 5. Start the Application

```bash
npm start
```

## 🧪 Running Tests

Run the automated test suite using:

```bash
npm test
```

The project includes unit tests, integration tests, and edge-case verification for important hotel operations.

## 🔄 How It Works

1. Connects to the hotel REST API.
2. Retrieves current hotel status, rooms, bookings, and events.
3. Processes incoming events and updates internal state.
4. Evaluates room suitability and guest requirements.
5. Executes appropriate API actions for assignments, cleaning, repairs, and replies.
6. Monitors operational deadlines and unexpected notices.
7. Handles API failures and reconciles uncertain operations.

## 🔐 Security

- API credentials are managed through environment variables.
- `.env` files are excluded from version control.
- Sensitive credentials should never be committed or shared publicly.

## 🎯 Business Problem Solved

Hotel teams spend considerable time managing room assignments, guest requests, housekeeping schedules, maintenance issues, and unexpected operational changes.

This project demonstrates how backend automation can reduce repetitive manual work, improve operational coordination, respond to guest needs, and help hotel staff manage daily operations more efficiently.

## 👨‍💻 Author

**Maneesh Kumar**

- GitHub: [@maneeshmkp](https://github.com/maneeshmkp)

---

⭐ If you find this project interesting, feel free to explore the repository and its implementation.

**Built with Node.js | REST APIs | JavaScript ES Modules**