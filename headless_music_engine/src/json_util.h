#pragma once

#include <string>
#include <vector>

namespace hme {

bool json_valid_object (std::string const& json);

std::string json_escape (std::string const& value);
bool json_string (std::string const& json, std::string const& key, std::string& value);
bool json_number (std::string const& json, std::string const& key, double& value);
bool json_bool (std::string const& json, std::string const& key, bool& value);
bool json_raw (std::string const& json, std::string const& key, std::string& value);
std::string json_set_string (std::string const& json, std::string const& key, std::string const& value);
bool json_is_array (std::string const& json, std::string const& key);
std::vector<std::string> json_array_values (std::string const& raw);
std::vector<std::string> json_array_objects (std::string const& raw);
std::string json_string_array (std::vector<std::string> const& values);

}
