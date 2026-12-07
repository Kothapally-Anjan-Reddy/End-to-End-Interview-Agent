'''This contains all the info about the project detailedly line by line what is required'''  #->This is called Docstring which explains what happens


from __future__ import annotations
# This is written in order to get no errors when the variables and methods types are same as themselves or mismatched

import argparse  #Python's built-in command-line argument parser.
# python main.py --user Anjan --company Contoso --questions 5       ->It's lets us provide arguments directly when launching the program instead of seperate it

import sys  #It is used for talking directly to interpreter.
# Here used for sys.stderr which is used to know what exactly happened when an error occurred

from pathlib import Path
# Instead of manipulating paths as ordinary strings, you can use methods such as: path.is_file(), path.resolve()

from src.config import AppConfig                                #->Loads and validates application settings
from src.models import Difficulty, InterviewState               #->Difficulty tells how many difficulty levels are supported and Interview state has Info and state for current Interview
from src.orchestrator import InterviewOrchestrator              #->Coordinates the major workflow stages
from src.storage.local_storage import LocalStorage              #->Handles persistent local and company history
# While importing nothing is created/space not reserved.They are only available in this file later they will be used.

OFFLINE_MODE = False    #->It is default False and offline is selected and if there is project fallback then it turns True

# Think of the parser as the component responsible for understanding the command typed into your terminal.

# parser.add_argument("--jd", type=Path, help="Path to job description (.txt, .md, .pdf, .docx)")
# parser.add_argument("--difficulty", choices=[item.value for item in Difficulty])
# parser.add_argument("--questions", type=int, choices=[5, 10, 15])
#  parser.add_argument("--offline", action="store_true", help="Skip live web search and use local fallback questions")
# ->See in pasring the cli we use some terms: type for the type we will be passing, if it is Path it expets to get an address but it does not verify a file is present or not but in choices it strictly checks whether user selects the appropriate one or not. If not we have to do it again
# Also see the the action argument it means if user did --offline then the variable contains set to True, otherwise default


def collect_state():
    # Its job is to collect all the inputs required to begin the interview workflow and assemble them into a single InterviewState object.
    pass

def main(): pass # This initializes &coordinates the workflows.

if __name__ == "__main__":
    raise SystemExit(main())        # This code ensures that this main.py file is executed when this is file is executed only not when some other file just imports it.


# Main.py main moto is creating a orcheastrator and invoking it by passing all state information, and main.py only says the sequence, while the orcheastrator implements internal steps



