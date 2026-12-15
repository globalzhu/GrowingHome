// Simulated pins and time. No GPIO or serial devices are opened.
#include <iostream>
#include <string>
#include "water_protocol.h"

int main() {
  awc::Controller controller;
  awc::Protocol protocol("bbaaddee01020304");
  uint32_t now;
  int low, high, leak;
  while (std::cin >> now >> low >> high >> leak) {
    std::cin.ignore();
    const awc::Inputs pins{bool(low), bool(high), false, false, false, false, bool(leak)};
    controller.sample(now, pins);
    char line[512];
    if (!protocol.report(line, sizeof(line), controller, pins, 25.2, 63)) return 1;
    std::cout << line << std::flush;
    std::string command;
    if (!std::getline(std::cin, command)) return 0;
    if (!command.empty()) protocol.receive(command.c_str(), controller, now, pins);
  }
}
