// The beacon of GOMX-3, a CubeSat by GomSpace that listened to aircraft from orbit (2015 to 2016).
// Written for this example from the public description of its beacon in gr-satellites. It is not the satellite's own code.
#include <stdint.h>
#define PACKED __attribute__((packed))
#define PANELS 3

typedef struct PACKED {
    uint32_t timestamp;
    uint16_t boost_voltage[PANELS];     // mV
    uint16_t battery_voltage;           // mV
    uint16_t output_current[7];         // mA
    uint16_t input_current[PANELS];     // mA
    uint16_t sun_current;               // mA
    uint16_t system_current;            // mA
    int16_t  temp[6];                   // degC
    uint8_t  battery_mode;
} power_t;

typedef struct PACKED {
    uint32_t timestamp;
    int16_t  board_temp, amplifier_temp;    // 0.1 degC
    int16_t  last_rssi;                     // dBm
    int16_t  last_frequency_error;          // Hz
    int16_t  background_rssi;               // dBm
} radio_t;

typedef struct PACKED {
    uint32_t timestamp;
    uint16_t boom_current[2], flash_current;    // mA
    int16_t  temp[2];                           // 0.1 degC
} computer_t;

typedef struct PACKED {
    uint32_t timestamp;
    uint16_t boom_current[2], flash_current, pwm_current, gps_current, wheel_current;   // mA
    int16_t  temp[2];                           // 0.1 degC
} attitude_t;

typedef struct PACKED {
    uint32_t timestamp;
    uint16_t current[7];                        // mA
    uint32_t last_aircraft;                     // its ICAO address
    float    last_latitude, last_longitude;     // deg
    uint32_t last_altitude;
    uint32_t last_time;
} aircraft_t;

typedef struct PACKED {
    uint8_t    kind;                            // = 0
    power_t    power;
    radio_t    radio;
    computer_t computer;
    attitude_t attitude;
    aircraft_t aircraft;
} gomx3_beacon_t;
